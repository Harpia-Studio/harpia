# Trust Pyramid Ledger: Harpia Studio

## Milestone 0: Gate, 3-Round Review & Foundation Evidence (2026-12-08)

- **Verify command:** `pnpm verify`, **EXIT 0** (25 Rust tests, 6 TS tests, `apps/web` + `apps/desktop` builds)
- **Vendored kit:** `tools/trust-kit` (`ai-trust-pyramid@0.2.0`, sha256 `82776994e0bb`), `verify-vendor.mjs` **OK**
- **Hook wiring:** `git config core.hooksPath` = `.githooks` (`pre-commit`, `pre-push`, `commit-msg`)
- **CI workflows:** `.github/workflows/ci.yml` + `.github/workflows/trust-lint.yml` (job `Lint`)
- **Adapter:** `pattern` (`trust-kit.pattern.config.json`, `trust-baseline.pattern.json`, `config-snapshot.pattern.json`)
- **Debt line:** `debt: 68 violations across 1 rule (delta vs baseline: 0)`
- **Gate proofs (`prove-gate.mjs --repo .`):** **21 passed, 0 failed**, 2 N/A (`disable-comment`, `format-enforced`)
- **Live GUI check:** `pnpm dev` launched cleanly on Wayland/X11; caught and fixed Tailwind v4 monorepo `@source "../";` directive (`ee9d639`).

## Milestone 1: Persistence, File Watcher, Git Engine & Workspaces Evidence (2026-12-08)

- **Verify command:** `pnpm verify` + `sh scripts/lint/run.sh check`, **EXIT 0**
  - Rust tests: 47 passed, 0 failed (`harpia-protocol` 5 unit + 23 `ts-rs` exports, `harpia-core` 11 unit incl. real `NativeFileWatcher` + `git init` + SQLite WAL + `fs_guard` symlink cycles + 1 full `workspace_lifecycle` integration, `harpia-server` 3 unit + 2 live HTTP/WS/SPA integration, `harpia-cli` 2 compiled-binary E2E tests covering `project` & `worktree` lifecycles)
  - TypeScript tests: 6 passed, 0 failed (`@harpia/protocol`: 4 binary golden/boundary tests + 2 `WebSocketTransport` state-machine tests)
  - Review loop: 3 high-reasoning (`pro`) review rounds completed (SQLite/Git/Watcher Correctness & Data Safety, Security/CLI/UI Races, Test Signal & Hook Trust Boundary); all concrete findings fixed and verified.
- **Debt line:** `debt: 68 violations across 1 rule (delta vs baseline: 0)`
