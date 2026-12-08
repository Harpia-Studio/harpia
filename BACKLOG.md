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
- [x] Reusable UI primitive set (`packages/ui/src/components/ui/primitives.tsx`), persisted `en`/`pt-BR` `i18n` scaffolding (`packages/ui/src/i18n/index.ts`), and view-keyed React `ErrorBoundary` recovery (`packages/ui/src/components/ErrorBoundary.tsx`).

---

## Milestone 1 — Persistence, File Watcher, Git Engine & Workspaces

**Goal:** Rock-solid local storage, native filesystem watching, production-grade Git worktree engine, and complete workspace lifecycle management.

### Phase 1.1 — SQLite WAL Persistence & Profiles
- [x] `rusqlite` WAL authority (`synchronous=FULL`, `checkpoint_fullfsync=ON`, `journal_size_limit`, `auto_vacuum=INCREMENTAL`, `busy_timeout=5s`, fail-closed future schema version validation before WAL enable, atomic project+root upsert).
- [x] Off-thread passive WAL checkpointing, atomic file publication (`temp + fsync + rename`), CAS write preconditions (monotonic `updated_at_ms`), exclusive OS file locking (`File::lock`), and `wal_checkpoint(TRUNCATE)` pre-migration backups with corruption-only quarantine.
- [x] Multi-profile local isolation (per-profile data dirs and switching), rolling `.bak.1..=3` index recovery, and journaled cross-profile project copy/move (`moveIntent` topological crash recovery).
- [x] OS MDM managed policy enforcement (`/etc/harpia/policy.json`, macOS Managed Preferences path, Windows ProgramData path, `.sha256` sidecar verification, `deny_unknown_fields`) failing closed on tampered/unreadable policy.

### Phase 1.2 — Native Filesystem & Watcher Engine
- [x] Strict authorized path containment (allowlist + registered worktree roots, existing/prospective canonicalization, symlink traversal, sibling-prefix blocking, and case-insensitive UNC/WSL host validation).
- [x] Native Rust file watcher (`notify` with canonical root registration, relative-path shallow `.git` + `.git/worktrees/*` filtering, `need_rescan()` overflow detection, 50ms non-starving coalescing, out-of-band delivery-health canary, crash-fuse backoff, and faulty-root quarantine).
- [x] Safe local file I/O: per-path serialized concurrent-edit guard (SHA-256 CAS), atomic write with Windows/AV rename retries, and symlink-cycle-safe `dir_size_bytes`.
- [x] Native Rust Ripgrep text search (`ignore` + `grep-regex` + `grep-searcher`) with `.gitignore` filtering, symlink containment, `maxResults` exact truncation, timeout cutoff, and unreadable-entry filtering.

### Phase 1.3 — Git Subprocess Engine & Worktrees
- [x] Priority & route-scoped `GitAdmissionScheduler` (global cross-route `Interactive` priority + starvation aging, `General`/`Network`/`Checkout` classes, per-route budgets, RAII permits, and `pause_ref_maintenance` coordination).
- [x] Non-interactive Git env (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`), per-repo mutex locks, `--no-optional-locks status --porcelain=v2 --branch`, strict ref/branch validation, and `--` option separators.
- [x] Pooled `git cat-file --batch` workers with atomic `suspend_repo` handle release before worktree removal and strict framing/size-cap validation.
- [x] Worktree creation (`--no-track -b`, `branch.<name>.base` lineage, `push.autoSetupRemote`, cone-mode sparse checkout with rollback, O(1) FS sparse detection), `harpia.yaml` `worktree.sharedDirectories` + `includeFiles`, and safe worktree removal.

### Phase 1.4 — Workspace Lifecycle, Multi-Repo, Hooks & Cleanup
- [x] Folder workspaces, Git projects, live `folder` -> `git` upgrade preserving IDs, hidden projects, repository icons, workspace emojis, project groups, parent/child nested worktree lineage, retired-names registry, sidebar pinning, sleep/wake state, and CLI (`harpia project`, `harpia worktree`, `harpia search`, `harpia profile`).
- [x] Multi-repo projects & TaskFolder workspaces (`create-multi`, per-member worktrees or symlinks, `attach`/`detach` member, atomic dirty-checkout pre-check + rollback on partial failure).
- [x] Workspace hooks (`harpia.yaml` `setup` and `archive` scripts with explicit `allow_hooks` opt-in, managed policy enforcement before creation, env injection, 30s timeout, bounded concurrent stdout/stderr draining, and exit-0 archive gate).
- [x] **Soft-delete & Recently Deleted Workspaces recovery** (policy-capped retention, hold-aware FIFO overflow eviction, restore, and 2-step permanent force delete with Root-workspace guard).
- [x] Crash-safe background removal (same-volume `.harpia-trash-*` rename with `dev:ino` identity pinning against TOCTOU, startup resume for pending removals) and single-flight Workspace Cleanup engine with nested-first ordering and pluggable fail-closed `SafetyHoldProvider` (terminal/editor/chat/orchestration holds wired in M2/M3/M4/M7).

---

## Milestone 2 — Native PTY Engine, Persistent Daemon & Terminal UI

**Goal:** Ultralight, crash-resilient native terminals with persistent background daemon, headless VT replay, port discovery, and multi-pane `xterm.js` workbench.

### Phase 2.1 — Native OS PTY Host (`crates/harpia-pty`)
- [x] Framed binary PTY bridge (`pty-bridge-v1`: `CMD_JSON`, `CMD_WRITE`, `CMD_FENCED_WRITE` with `expected_fg_pgid`, `EVT_JSON`, `EVT_DATA`, 16 MiB cap).
- [x] Safe cross-platform PTY engine (`portable-pty` with serialized spawn lock, `Drop` + rollback cleanup, `SIGHUP`/kill teardown, and `0o600` Unix socket daemon with `peer_cred` + exclusive lockfile + constant-time bearer token).
- [x] Per-session 16 MiB bounded write queues (+ 4 KiB control-write headroom) on dedicated writer thread and `process_inspect` (`fg_pgid`, foreground process name, descendant tree, start-time ticks).
- [x] Live handover hub (`OutboundHub` + `SessionReconnectBuffer`: causal stream freeze, 4 MiB/PTY buffering without ever dropping `Exit`/`InputClosed`, epoch controller claim, `resume_stream` / `abort_handover`).
- [ ] Windows direct Win32 `CreatePseudoConsole` ConPTY + kill-on-close Job Objects + owner-SID Named Pipe daemon (platform-specific Windows hardening, see Phase 11.3).

### Phase 2.2 — Persistent Terminal Daemon, VT Emulation & History
- [x] Unix Domain Socket daemon (`0o600`, atomic lockfile ownership, `peer_cred` EUID verification, constant-time bearer token auth) + `HostTerminalLedger` active terminal admission cap + two-lane non-blocking WebSocket binary PTY streaming (`FIRST_PTY_CHANNEL_ID = 100`).
- [x] Streaming VT/OSC scanner (OSC 7 CWD, OSC 0/2 title, OSC 133/777 prompt-ready barrier, ANSI/charset stripper) and durable scrollback history (`ScrollbackHistory` with capped disk persistence, UTF-8 boundary-aligned byte-offset cursor reads, and cold-restore replay).
- [x] Wired terminal-host coordination into Workspace `sleep`/`deletePermanent` and `TerminalSafetyHold` (`SafetyHoldProvider` fail-closed cleanup hold when active terminals exist).
- [x] Headless VT grid `HCK1` RLE+SHA-256 checkpointing (`crates/harpia-pty/src/checkpoint.rs`), Linux `systemd-run --user --scope --collect` cgroup v2 slice builder, and locked `0o600` `ProviderRelaySpool` bounded disk spool.

### Phase 2.3 — Shell Readiness, Ports & Config Import
- [x] Content-addressed shell wrappers (`zsh`, `bash`, `fish`, PowerShell) with `OSC 7` + `OSC 133/777` prompt-ready barrier.
- [x] OS-native listening TCP port discovery (Linux `/proc/net/tcp` + `/proc/net/tcp6` + socket inode owner attribution to active terminals/workspaces) and split-chunk-safe `AdvertisedUrlWatcher` (PTY localhost URL extraction).
- [x] Terminal config & theme importers: **Ghostty**, **Kitty** (cycle-safe recursive `include` with root containment), and **Warp Themes** (bounded 256 KiB YAML).
- [x] `LocalhostWorktreeLabelProxy` (`<label>.harpia.localhost:<port>` loopback HTTP/1.1 + WS reverse proxy in `crates/harpia-pty/src/proxy.rs` with RFC 9112 strict header validation, `Host` rewrite, loop/ownership protection, and `terminal.proxy.*` RPCs).

### Phase 2.4 — Terminal Workbench UI (`packages/ui`)
- [x] `xterm.js` + custom `StableCellFitAddon`, search (`SearchAddon`), and web links (`WebLinksAddon`) over `HarpiaTransport` with byte-offset cursor streaming.
- [x] Recursive split pane workbench (`splitTree.ts` + `TerminalWorkbench.tsx`) with horizontal/vertical splits, sibling promotion on close, Quick Commands bar, listening-port badge, and `harpia terminal` CLI (`list|create|send|read|wait|stop|ports|import-theme`).
- [x] Terminal pane UX upgrades (`TerminalWorkbench.tsx`): per-pane accent color picker, floating overlay drawer with scrim & `Escape` dock, `term.focus()` sync, and `Ctrl+Tab` / `Ctrl+Shift+Tab` pane cycling.

---

## Milestone 3 — Code Editor, Diff Review, Specialized Viewers & Forges

**Goal:** Full native code editing, single & combined multi-file AI diff review with inline notes, specialized document viewers, and multi-forge PR/MR workflows.

### Phase 3.1 — Code Editor, Autosave & File Lifecycle
- [x] Core code editor workbench (`CodeAndDiffWorkbench`), file explorer tree, SHA-256 CAS atomic saves preserving POSIX permissions, binary/non-UTF-8/truncated read-only guards, `.git/` & symlink escape denial, global Ripgrep search panel, and fail-closed `UnsavedEditorHoldRegistry` `SafetyHoldProvider` wiring.
- [ ] `MonacoEditor` upgrade with word wrap, EOL, whitespace, unicode highlight, format-on-save, final newline, gutter context menu, contextual path+line copy, large-paste guard, and view-state persistence.
- [ ] Debounced autosave, self-write registry, watcher reload coalescer, external file change banner & compare dialog, deleted-file handling, untitled rename, drag-and-drop file open, Quick Open (`Cmd+P`), notes, script editor, and external editor launch (`VS Code`, `Zed`, custom).

### Phase 3.2 — Diff Review, Inline Comments & Conflict Resolution
- [x] Diff & Source Control workbench (`uncommitted`, `staged`, `branch` modes with dynamic base-ref resolution, UTF-8-safe 2 MiB truncation, `--porcelain=v2 -z` changed-files list), interactive `GitGraphTab` commit log (unborn-HEAD safe), and live line `GitBlame` in the editor header.
- [ ] Single-file `DiffViewer` (side-by-side, collapse unchanged regions, whitespace toggle, encoding selector, `ImageDiffViewer`), virtualized multi-file `CombinedDiffViewer` (`all`, `commit` modes, inline editing inside diffs), `@pierre/diffs` inline agent diff cards, inline review comments/annotations + `SendNotesMenu`, and dedicated 3-way `ConflictReview` surface.

### Phase 3.3 — Rich Markdown & Specialized Document Viewers
- [x] Built-in Markdown preview, CSV table viewer, and Jupyter Notebook (`.ipynb`) cell/output viewer in `CodeAndDiffWorkbench`.
- [ ] **TipTap Rich Markdown Editor:** slash menu (`/`), formatting toolbar, tables, task lists, `<details>`, lowlight code blocks, `@` doc-links, emoji completion, image paste/drop/picker, lossless block reconciliation, spellcheck, and inline review annotations.
- [ ] **Advanced Document & Media Viewers:** Mermaid diagram pan/zoom modal, PDF export, `ipykernel` live execution bridge, editable `CsvGrid` / paged worker CSV, `pdf.js` viewer with form filling, `ImageViewer` (pan/zoom, PNG export, carousel), SVG viewer, audio/video `MediaViewer`, and binary open-in-default-app.

### Phase 3.4 — Source Control & Multi-Forge PR/MR Workflows
- [x] Staging/unstaging (including unborn-HEAD repos), commit & amend, unified `HostedReviewInfo` detection & credential-redacted review URL generation across all 5 forges (GitHub, GitLab, Bitbucket, Azure DevOps HTTPS/SSH v3/`visualstudio.com`, Gitea/Codeberg).
- [ ] Branch management, base-ref picker, detached HEAD badge, AI commit/PR message generator with `{variable}` recipe chips, PR template + linked-issue parsing, and live Forge API CRUD (GitHub multi-account PRs/stacked PRs/checks/`pr-watch`/Projects v2, GitLab MRs/pipelines, Bitbucket/Azure DevOps/Gitea status checks; depends on Milestone 5 Vault/Auth).

---

## Milestone 4 — Multi-Agent Engine, Multi-Account, Native Chat & Media

**Goal:** Parallel autonomous agent orchestration across 47 TUI + 25 structured/ACP providers with multi-account auto-switching, durable native chat, checkpoints, and voice dictation.

### Phase 4.1 — Agent Runtime, ACP & Provider Catalog
- [x] Core Multi-Agent Catalog (15 built-in TUI, Structured & ACP agents including Claude, Codex, Pi, Gemini, Antigravity, OpenCode, Cursor, Copilot, Qwen Code, Droid, Amp, Goose, Aider, Grok, Kimi) with capability invariant validation, live `PATH` detection, safe `--` argv/flag/env/stdin prompt injection, and workspace PTY launch (`agent.catalog`, `agent.installed`, `agent.launch`).
- [ ] Expanded 47 TUI/PTY catalog quirks (paste-ready signals, retry budgets, CSI-u key encodings, `claude-agent-teams` pane wrapper), live Native Structured adapters (`claude` stream-json, `codex` App-Server, `pi` JSONL-RPC), 22 ACP dialects & multiplexed shared ACP server with SHA-256 registry binary downloader, and managed CLI updates/hooks.

### Phase 4.2 — Multi-Account, Auto-Switching & Usage Analytics
- [x] Isolated multi-account homes (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CONFIG_DIR`, `CURSOR_CONFIG_DIR`, `GROK_HOME`) with strict path confinement & `0o700` dirs, priority reorder, pause/resume, and atomic idempotent **Automatic Account Switching** (`account.switchAfterLimit` with `cut_id` deduplication and 5h default cooldowns).
- [ ] **Live Quota / Rate-Limit Polling & Historical Token/Cost Analytics:** 13 provider quota fetchers with viewer-aware polling + status bar meters, and background JSONL byte-offset token/cost analytics worker (depends on Milestone 5 Vault/Auth).

### Phase 4.3 — Native Chat, Journal, Auto-Compact & Checkpoints
- [x] **SQLite Session Journal (`agents-journal.db`):** fail-closed WAL with `synchronous = FULL`, `user_version` & `quick_check`, monotonic `runtime_fence` & `context_epoch`, message sequencing, queued follow-ups, `ActiveChatHoldProvider` (`SafetyHoldProvider` blocking cleanup & sleep while streaming/waiting-approval), sleep/wake session coordination, capability-checked chat forking (`checkpoint`/`tip`/`portable`), cross-session search, rollback-safe **Git Rewind Checkpoints** (routed through `GitEngine` locks + `suspend_repo`), and `AgentChatWorkbench` UI.
- [ ] **Auto-Compact, Crash Recovery & Transcript Import:** configurable token-threshold & 1h prompt-cache compaction, `AgentSessionRecoveryCapsule`, native transcript import/tail across providers, chunked file/image attachments, clipboard image conversion, inline visuals, and surface switching (Native Chat <-> CLI).

### Phase 4.4 — Artifacts & Voice Dictation
- [x] **Artifacts:** durable SQLite create/update (with SHA-256 CAS), list, delete, and expiration tracking for Markdown & CSP-sandboxed (`DOMParser` + `sandbox=""`) HTML artifacts.
- [ ] **Cloud Artifact Publishing & Voice/Dictation:** cloud publish/unshare links, local GGUF STT worker (`transcribe-cpp` + Silero VAD), OpenAI-compatible cloud STT, custom vocabulary, and LLM dictation cleanup (depends on Milestone 5 Vault/API Keys).

---

## Milestone 5 — Security Suite (`crates/harpia-vault`)

**Goal:** Zero-plaintext credential architecture protecting secrets, authenticated CLIs, API keys, browser passwords, and sensitive files from autonomous agents.

### Phase 5.1 — OS Keyring, Host Sealing & Project Secrets
- [x] `HostSecretStore` (`AES-256-GCM` + `HKDF-SHA256` + AAD context binding + `Zeroizing` key material + protection-gap reporting), atomic owner-only `0600`/`0700` file I/O (`O_CREAT|O_EXCL` + file & parent-dir `sync_all` + fail-closed `symlink_metadata`), and `SecretScrubber` (`raw`/URL-encoded/JSON-escaped zeroized echo forms).
- [x] **Scoped Project & Global Secrets:** `Folder (deepest) > Project > Global` precedence, fail-closed `normalize_folder_scope`, stage filtering (`build`/`runtime`/`both`), `direct` vs `sealed` agent exposure with `sealed` shadowing, metadata-only `resolve_summary`, `.env` secret extraction, and 4 binding kinds (`host-vault`, `host-env`, `aws-secrets-manager`, `onepassword`).
- [ ] Native OS keychain backend (`keyring`/macOS Keychain/Linux Secret Service/Windows DPAPI), live external secret provider fetchers (`aws-secrets-manager`, `op inject` batching with prefix allowlist), and Windows DACL ACL enforcement.

### Phase 5.2 — Sealed CLI Vault
- [x] All 13 providers (`aws`, `gh`, `gcloud`, `sentry`, `twilio`, `stripe`, `eas`, `vercel`, `fly`, `supabase`, `kubectl`, `docker`, plus `custom` blocking shells/interpreters and loader/hijack env vars).
- [x] Policy engine (`never` / `ask` / `allow-readonly`), single-use server-minted SHA-256-bound `approval_grant`, durable UTC-day `daily_limit` enforcement, workspace-contained `cwd` guard, inherited auth env stripping, and stdout/stderr secret scrubbing.
- [x] Hardened structured command classifier & exfiltration blocker: blocks universal exfil flags, verbose/debug aliases (`-v*`, `--v=9`, `gh auth status -t`, `--log-level=debug`), endpoint/host redirect flags (`--endpoint-url`, `--host`, `-H`, `-s`, `--kubeconfig`), provider secret-read subcommands (immune to flag insertion & `kubectl` compound resources), and fails closed to `Mutating` on interleaved flags.
- [ ] Ephemeral RAM-backed (`/dev/shm`) multi-file bundle materialization with post-run OAuth/session refresh re-sealing (`bundleRevision` CAS) and verified-bot allowlist (depends on Milestone 7 Bots).

### Phase 5.3 — API Keys & Local Loopback HTTP Gateway
- [x] Sealed `ApiKeyStore` with strict LDH public-DNS `allowed_hosts` validation (rejecting wildcards, userinfo, IPv6 brackets, octal/hex/shorthand IPv4, `localhost.`, port `:0`), strict HTTP method/header token & CRLF guards, DNS-rebinding `validate_gateway_headers` (`Origin`/loopback `Host`), and placeholder env builder (`<ENV>_BASE_URL`).
- [ ] Live direct HTTPS proxy (`harpia http --key` with `redirect: manual` & response scrubbing) and lazy `127.0.0.1:<ephemeral>` `ApiKeyGateway` HTTP server with 12h/lease grants & max 16 in-flight per grant.

### Phase 5.4 — Hybrid Agent File Protection, OS Secret Shield & Approval Audit
- [x] 3-mode file protection (`allow > hard > soft-scrub`) covering `.env*`, `*.env`, `.envrc`, private keys, service accounts, `.npmrc`, `.netrc`, `.tfstate*`, `.aws/credentials`, `.config/gh/hosts.yml`, `.docker/config.json`, `.kube/config`, `.git-credentials`, and Harpia's own vault files; symlink canonicalization anchored at `cwd` BEFORE `ALLOW_OVERRIDE_PATTERNS`.
- [x] **Mode 1 (`PreToolUse` Guard):** `evaluate_file_guard` blocking file tools, shell globs/char-classes/brace-obfuscation, ANSI-C escapes (`$'\...`), quote-splitting, and >64 segment floods (fail-closed).
- [x] **Mode 2 (Hard OS Sandbox):** `detect_sandbox_engine` + hardened Linux **Bubblewrap (`bwrap`)** command builder (`--dev-bind / / --die-with-parent --new-session --unshare-pid --proc /proc --unshare-net --tmpfs <dir> --ro-bind /dev/null <file>`).
- [x] **Two-Phase `SealedAuditLog`:** append-only per-line-sealed NDJSON (`0600`, 3-generation rotation, `started` fsynced before secret unseal, fail-closed `AuditError::Tampered` on corruption/tampering, `use_id` deduplication).
- [ ] macOS Seatbelt (`sandbox-exec`) profile generator, native Touch ID / in-app serialized approval modal UI, and sealed Browser Password Store (depends on Milestone 10 CDP Browser).

---

## Milestone 6 — Standalone Rust CLI (`crates/harpia-cli`)

**Goal:** Fast, single-binary Rust CLI exposing full parity across all 53 command domains for both humans and autonomous agents.

### Phase 6.1 — CLI Runtime & Core Domains
- [x] Fast-path `--version`, declarative `clap` command parser, JSON/human output formatting, global `--url` / `HARPIA_SERVER_URL` remote targeting (with strict endpoint validation, bounded streaming reads, unified timeouts), `status`, `profile` (`list|create|switch`), and `agent-context` introspection. *(Note: `mcp stdio-bridge` ships with Milestone 8 Phase 8.2 MCP Servers.)*
- [x] Core workspace & terminal commands: `info`, `ping`, `serve`, `channel`, `status`, `worktree` (`list|create|create-multi|status|sleep|archive|restore|rm|cleanup`), `terminal` (`list|create|send|read|wait|stop|ports|import-theme`), `project` (`list|add|rm`), and `search`.
- [x] Files, git, chat & artifacts: `file` (`ls|read|write` with SHA-256 CAS), `git` (`changed|diff|stage|commit|log|blame|review`), `chat` (`list|create|messages|send|status|enqueue|fork|search|checkpoint-create|checkpoint-list|checkpoint-restore`), and `artifacts` (`list|create|update|delete`).

### Phase 6.2 — Security, Agent, Orchestration, Bots & Integrations CLI
- [x] Security commands: `cli` (`list|add|classify|run|shield-status`), `secrets` (`list|set|delete|resolve` with stdin/env secret input), `keys` (`list|add|delete`), `shield` (`status|check`), and `audit` (`list`).
- [x] Agent & account commands: `agent` (`catalog|installed|launch`) and `account` (`list|add|pause|remove|switch-after-limit`).
- [x] Orchestration, bots & automations CLI (`orchestration`, `bot`, `automations`, `connectors` incl. WakaTime).
- [x] Extensions & integrations CLI (`rules`, `memory`, `skills`, `mcp`, `plugin`).
- [x] Remote, browser & visual automation CLI (`host`, `pair`, `serve`, `vm`, `browser`, `computer`, `emulator`).

---

## Milestone 7 — Orchestration, Bots, Automations & External Connectors

**Goal:** Autonomous multi-agent DAG coordination, persistent bot personas, scheduled/event-driven background runs, and full third-party workflow integrations.

### Phase 7.1 — Multi-Agent Orchestration & Peer Guards
- [x] Fail-closed SQLite WAL orchestration database (`runs`, `tasks`, `worker_dispatches`, `messages`, `decision_gates`, `peer_rate_window`) with `synchronous = FULL`, `busy_timeout`, `quick_check`, and `IMMEDIATE` transactions.
- [x] DAG coordinator (`decomposing` -> `dispatching` -> `monitoring` -> `merging` -> `done`/`failed`): dependency promotion, concurrency cap, stale-base guard (>20 commits drift), 3-failure circuit breaker opening human decision gates (with `retry`/`skip`/`abort-run` transitions), nested worker depth limit (`MAX_WORKER_DEPTH = 3`), and `ActiveOrchestrationHoldProvider` blocking workspace sleep/delete/cleanup.
- [x] Typed mailbox & `worker_done` atomic settlement (anti-replay active-state enforcement, assignee authority, prose sanitization preserving settlement, routing to `runs.coordinator_handle`). *(Note: cross-machine federation over paired servers tracks Milestone 9 Phase 9.3.)*
- [x] **Peer Guards & Anti-Loop Protection:** Unicode/control-char normalization, hard-blocks (self-send, reserved handles, privilege escalation, disable-hooks, secret exfiltration), single-use SHA-256 payload-bound server approval grants (cross-privilege, cross-workspace, restricted actions, 6 msgs / 120s SQLite anti-loop rate limit), and `[Harpia Peer Agent Message - NOT from the human user]` trust-boundary envelope.

### Phase 7.2 — Autonomous Bots & External Conversations
- [x] Bot home (`<profile>/bots/<folder>`): folder-collision DB reservation, symlink-free canonical containment, managed `AGENTS.md`/`CLAUDE.md`/`bot.json` (ownership verified), user-owned `SOUL.md`/`MEMORY.md`/`memory/`/`skills/`.
- [x] **Bot Memory & Nightly Tidy-Up:** `L<n>#<sha256_4>` snapshots (300-line index cap), protected owner & undated/invalid-date lines, `Merge`/`Retire`/`Demote` ops with <=25% loss cap, overlap/newline/secret-line rejection, archive-before-index atomic write, and Undo history.
- [x] **Bot Items & Bot Groups:** SQLite `bot_items` with optimistic `version` CAS, ask prompts/options & linked refs; `bot_groups` with verified `root_request_id` anchoring, `stopped_through_sequence` halt, code/quote-aware `@Name` extraction, and `<quoted_room_history>` untrusted wrapper. *(Note: cloud sharing links & Slack/OAuth cloud relays require external OAuth/cloud infrastructure and live behind the connector abstraction.)*

### Phase 7.3 — Automations & Webhooks
- [x] 60s tick scheduler (`automation.tick`): real 5-field UTC cron validator & matcher, interval schedules, single-claim `--once` with deadline expiry, and SQLite-persisted per-automation serialized lanes (`SkippedUnavailable` folding + `automation.run.complete` lane release).
- [x] Event triggers (`automation.triggerEvent`): Slack (`mentioned`/`message`/`reaction`), GitHub (`pr_opened`/`ci_failed`/`review_requested`/`workflow_finished`/`security_alert`), Linear (`assigned`/`mentioned`/`issue_created`/`issue_moved`), Webhooks (`call`), and local Google (`gmail.new_email`, `calendar.starting_soon`) with text and `from_owner` filters.

### Phase 7.4 — Issue Trackers, Productivity & Time Tracking
- [x] **Linear, Jira & Connectors:** SQLite tracker registry storing `UPPER_SNAKE_CASE` Vault secret references only (never raw tokens), strict HTTPS/public-DNS SSRF URL validation, idempotent `ON CONFLICT` issue cache (`connector.issue.upsert`/`list`), and bidirectional **Jira ADF <-> Markdown** converter (headings, paragraphs, bullet/ordered lists, code blocks, hard breaks).
- [x] **WakaTime Hour Tracking & Relay:** lossless multi-section `~/.wakatime.cfg` INI codec (preserving `[projectmap]`/`[git]` and rejecting INI injection), `WakaTimeRelayScheduler` (`Open` vs `Selected` mode with 8x primary project weighting and `remote_owned_hosts` exclusion), and SQLite heartbeat buffer (`wakatime.heartbeat.record`/`list`).

---

## Milestone 8 — AI Memory, Global Rules, Skills, MCP & Plugins

**Goal:** Persistent cross-project knowledge, canonical global rules sync, reusable skills, host-wide MCP multiplexing, and an extensible plugin runtime.

### Phase 8.1 — AI Memory & Global Rules
- [x] **AI Memory:** fail-closed SQLite WAL wiki store (`memory.write`, `memory.read`, `memory.search`, `memory.lint`) with safe slug validation, hybrid title/tag/body search (parsed tags, deduplicated terms), and per-project duplicate-title & empty-page lint.
- [x] **Global Agent Rules:** canonical `AGENTS.md` with atomic symlink-contained writes (`ensure_contained_no_symlinks`), managed-copy SHA-256 tracking (`rules_managed_hashes`), conflict resolution (`refuse`/`backup-and-replace`/`import-and-replace` with divergent-edit fail-closed guard), and sync across all **10 agent targets** (`claude`, `codex`, `gemini`, `opencode`, `copilot`, `qwen-code`, `droid`, `amp`, `pi`, `goose`).

### Phase 8.2 — Skills & MCP Servers
- [x] **Skills:** multi-root discovery (`skills.list`), deterministic recursive SHA-256 tree-digest verification (`compute_skill_tree_sha256`), case-collision & Windows drive-prefix rejection, and rollback-safe staging swap (`skills.install`).
- [x] **MCP Servers:** host-wide HTTP & stdio/shared-stdio catalog (`mcp.server.add`/`list`) storing `UPPER_SNAKE_CASE` Vault secret references only (with strict loopback/HTTPS URL & port validation), and atomic config sync across all **11 agent targets** (`mcp.sync`).

### Phase 8.3 — Plugin System
- [x] Verified plugin registry (`plugin.install`/`list`/`consent`/`revoke`/`audit`) with 64-hex SHA-256 content verification, remote kill-list revocation blocking install/consent/execution, zero default capabilities with explicit per-capability consent gating (`require_plugin_capability`), idempotent same-SHA reinstall preservation, and SQLite audit trail.

---

## Milestone 9 — Remote Execution, Headless Server, SSH, WSL, VMs & Mobile

**Goal:** Transparent local-and-remote execution across SSH hosts, headless `harpia serve` servers, paired machines, WSL distros, ephemeral VMs, and mobile companions.

### Phase 9.1 — SSH Transport & Port Forwarding
- [x] SSH host registry (`remote.ssh.add`/`list`), strict ASCII option-injection guard (`validate_ssh_token`), fail-closed host-key pinning & TOFU downgrade protection (`remote.ssh.verifyHostKey` with constant-time fingerprint verification and anti-overwrite protection), and transactional port-forwarding registry (`remote.ssh.forwardCreate` with active `local_port` uniqueness and `DynamicSocks`/`Local` validation).

### Phase 9.2 — Headless Daemon (`harpia serve`) & Managed Servers
- [x] Standalone Rust `harpia serve` binary (`crates/harpia-server`) with Axum HTTP+WebSocket RPC, static `apps/web` SPA hosting, and `evaluate_network_source` (`remote.network.check`) normalizing IPv4-mapped IPv6 and enforcing `loopback-only` / `lan-rfc1918` / `tailscale` / `gated-public` while unconditionally denying unspecified, link-local, multicast, and broadcast addresses.

### Phase 9.3 — Paired Servers, E2EE & Mobile Cloud Relay
- [x] Cross-machine server pairing (`remote.pair.createInvite`/`accept`/`list`/`revoke` + CLI `harpia pair`) with single-use expiring invites, anti-reflection, constant-time E2EE `transcript_hash_b64` pinning, durable revocation, and fail-closed Mobile RPC method allowlists (`paired-desktop`, `default-scope-host`, `execution-host`) blocking vault & pairing admin methods.

### Phase 9.4 — WSL Hosts & Ephemeral VMs
- [x] **WSL:** distro registry, strict **no-boot policy** (`remote.wsl.canBoot` denying `background-poll` on stopped distros), and bidirectional Windows UNC <-> Linux path mapper (`remote.wsl.mapPath`) with case-insensitive prefixes and traversal/control-char rejection.
- [x] **Ephemeral VMs:** recipe & instance lifecycle (`remote.vm.recipeCreate`/`recipeList`/`provision`/`transition` + CLI `harpia vm`) with write-ahead provisioning persistence, strict state-machine allowlist, and constant-time root-integrity digest verification on `Suspended -> Running` resume.

---

## Milestone 10 — Browser Automation (`crates/harpia-cdp`), Mobile Emulator & Computer Use

**Goal:** Full visual testing, browser automation, mobile emulator control, and OS GUI automation without Electron dependencies.

### Phase 10.1 — External Chromium CDP & Agentic Browser (`crates/harpia-cdp`)
- [x] External Chromium/Chrome binary detector (`browser.binaries`), per-worktree isolated browser sessions (`browser.session.create`/`navigate`/`list`/`close`), strict `validate_browser_url` navigation policy (blocking `file://`, `javascript:`, `chrome://`, `data:`, embedded userinfo, and `doc-preview://..` traversal), and WebRTC `disable_non_proxied_udp` + session-scoped localhost self-signed cert flags.
- [x] Loopback `CdpWsProxy` DNS-rebinding & constant-time bearer-token guard (`browser.proxy.check`) rejecting non-loopback `Host`, cross-origin/path-bearing/null `Origin`, and missing/invalid bearer tokens.
- [x] Recursive AX/DOM snapshot password masker (`browser.snapshot.mask`) with `MAX_SNAPSHOT_DEPTH = 64` cap, zero-width/separator normalization (`api_key`, `password`, `otp`, `cvv`, `token`, etc.), and `ancestor_masked` propagation down to child `StaticText`/`InlineTextBox` nodes.

### Phase 10.2 — Mobile Emulators
- [x] Unified `EmulatorBridge` (`emulator.lease.acquire`/`release`/`list` + CLI `harpia emulator`) with strict device-serial injection/traversal validation (`validate_device_serial`), per-worktree exclusive leases (idempotent for same `(workspace_id, platform)`, rejecting cross-workspace steals & platform mismatches), and ownership-checked lease release.

### Phase 10.3 — Computer Use (Cross-Platform GUI Automation)
- [x] Cross-platform capability probe (`computer.capabilities` reporting macOS `AXUIElement`/`ScreenCaptureKit`, Linux `AT-SPI-2.0`/`Wayland-X11`, Windows `UIAutomation`/`Win32-DXGI` with background-launch default).
- [x] Fail-closed Computer Use safety guards (`computer.guard.check` + CLI `harpia computer guard-check`): blocks password managers (`1password`, `bitwarden`, `dashlane`, `lastpass`, `nordpass`, `proton pass`, `keepass`, `keychain access`, `com.apple.Passwords`, `gnome-keyring`, `kwallet`, etc., immune to invisible Unicode & bundle-ID variants) and canonicalized dangerous OS shortcuts (`meta+q`, `alt+f4`, `ctrl+alt+del`, `meta+alt+esc`, `meta+l`, `ctrl+shift+q`, `alt+sysrq`, regardless of modifier order, aliases, separators, or extra modifiers) unless explicitly allowed.

---

## Milestone 11 — Complete App Shell, Settings Suite, OS Polish & v1.0 Release

**Goal:** Full daily-driver desktop polish across macOS, Windows, and Linux: every shell region, dashboard, status bar widget, settings pane, OS bridge, and signed installer. Apply the `ui-design`, `ui-explore`, `ui-motion`, and `ui-review` skills so the UI stays closely faithful to Orca's proven layout and ergonomics while enforcing Harpia Studio's craft floor (`#0F1115`, pure white, silver-gray, `#D9531E`), micro-interactions, and anti-slop review gates.

### Phase 11.1 — App Shell, Navigation, Agent Dashboard & Status Bar
- [x] Orca-faithful App Shell (`HarpiaApp.tsx`): optional left App Rail, collapsible & pointer/keyboard-resizable Left Sidebar (`210px-420px`) with Projects/Worktrees & Trash, custom titlebar with Back/Forward workspace history (`Alt+Left`/`Alt+Right`), workbench mode tabs (`Chat`, `Terminal`, `Code & Diff`, `Overview`), and motion-safe Harpia brand tokens (`#0F1115`, `#D9531E`, zero `ui-slop-check.mjs` findings).
- [x] **Agent Dashboard (`AgentDashboard.tsx`):** 4-bucket Kanban (`Needs You`, `Working`, `Done`, `Idle`) powered by live `chat.list`, `orchestration.run.list`, `orchestration.gate.list`, and `bot.list` RPCs, with text/workspace filters, inline Decision Gate resolution (`retry`/`skip`/`abort-run`), and "Reveal in workspace".
- [x] **Status Bar (`StatusBar.tsx`):** active channel badge, transport mode (`Tauri IPC` / `Remote WS`), workspace Git branch & dirty count, live PTY session manager popover (with kill action), Security Vault posture chip, Environment Doctor status indicator, and right-click/button visibility customizer.
- [x] Universal Command Palette (`Cmd/Ctrl+K`) and Quick Workspace Switcher (`Cmd/Ctrl+P`) (`CommandPalette.tsx`) with instant 0ms Frequency Gate interaction, accessible `combobox`/`listbox` keyboard navigation, and global shortcuts (`Ctrl+,`, `Ctrl+B`, `Alt+Arrows`) guarded against `.xterm` and editable inputs.

### Phase 11.2 — Unified Settings Suite (4 Grouped Sections)
- [x] **AI Capabilities:** Agents & Catalog (`agent.catalog` + `agent.installed`), AI Provider Accounts (`account.list`), Global Rules (10-target overview), AI Memory Wiki (`memory.search`), MCP Servers (`mcp.server.list`), and Secrets & Vault (`vault.status` + `vault.cli.list` + `vault.secret.list` + `vault.apikey.list`).
- [x] **Set Up:** General & Workspace Disk Footprint (`workspace.spaceAnalysis`), Bots (`bot.list`), and Appearance & Layout (App Rail, Sidebar visibility/width, Status Bar widget toggles).
- [x] **Workflows:** Automations (`automation.list`), Connectors & WakaTime (`connector.config.list`), and Browser & Computer Use (`browser.binaries` + `browser.session.list` + `computer.capabilities`).
- [x] **Interface, Remote & System:** SSH Hosts, Paired Servers & VM Recipes (`remote.ssh.list` + `remote.pair.list` + `remote.vm.recipeList`), Plugins (`plugin.list`), Shortcuts Reference, Environment Doctor + Redacted Diagnostic Bundle Export (`diagnostics.doctor` + `diagnostics.bundle.export`), and Open Source Licenses (`THIRD_PARTY_LICENSES.md`).

### Phase 11.3 — Platform-Native OS Bridges (Deferred to OS-Specific Release Runners)
- [ ] **macOS:** Carbon keyboard layout reader, native `NSStatusItem` menu bar helper, `UNUserNotificationCenter` status probe, `proc_pid_rusage` physical footprint meter, and `SOCKINFO_TCP` local socket owner verification (requires macOS runner).
- [ ] **Windows:** native Rust `harpia-agent-hook.exe` & `harpia-cli-launcher`, Focus Assist / Quiet Hours check, fail-closed Registry reader, DACL/SDDL & Credential Manager & breakaway job helpers (requires Windows runner).
- [ ] **Linux:** Wayland `ext_data_control_v1`/`zwlr_data_control_v1` clipboard helper (AppImage-safe, up to 16 MiB), tiling window mode support, and D-Bus Secret Service bus resolution.

### Phase 11.4 — Observability, Licensing & Signed Cross-Platform Releases
- [x] Local OTel-style bounded span ring buffer (`diagnostics.spans.record`/`list`), read-only `environment-doctor` (`diagnostics.doctor` + `harpia doctor`), and idempotent secret-redacting diagnostic bundle export (`diagnostics.bundle.export` + `harpia doctor --bundle`).
- [x] **Open Source Licenses screen** (`Settings -> Open Source Licenses` and App Rail button) displaying `THIRD_PARTY_LICENSES.md`.
- [ ] Auto-updater with release channels/delays, active-agent/daemon install holds, remote server release policy, and signed cross-platform installers: macOS (`.dmg`, Apple Silicon & Intel, notarized), Windows (`.msi` / `.exe`), and Linux (`.AppImage`, `.deb`) (requires release signing certificates & CI runners).
