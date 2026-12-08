# Trust Pyramid Ledger: Harpia Studio

## Milestone 0: Gate, 3-Round Review & Foundation Evidence (2026-12-08)

- **Verify command:** `pnpm verify` (`cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace && pnpm typecheck && pnpm test:ts && pnpm build:web && pnpm build:desktop:frontend`), **EXIT 0**
  - Rust tests: 25 passed, 0 failed (`harpia-protocol` 5 unit + 11 `ts-rs` exports, `harpia-core` 3, `harpia-server` 3 unit + 2 live HTTP/WS/SPA integration, `harpia-cli` 1 compiled-binary integration)
  - TypeScript tests: 6 passed, 0 failed (`@harpia/protocol`: 4 binary golden/boundary tests + 2 `WebSocketTransport` state-machine tests)
  - Review loop: 3 high-reasoning (`pro`) review rounds completed (Architecture/3-Channel Isolation, Security/Protocol Boundaries, Test Signal/Anti-Tautology); all concrete findings fixed and verified.
  - Live E2E smoke: `harpia info`, `harpia channel (prod/preview/dev)`, `harpia serve --web-dir apps/web/dist`, `GET /health`, `GET /`, `harpia ping --url`, and live WebSocket text + binary + protocol-close integration (ALL PASSED)
- **Vendored kit:** `tools/trust-kit` (`ai-trust-pyramid@0.2.0`, sha256 `82776994e0bb`), `verify-vendor.mjs` **OK**
- **Hook wiring:** `git config core.hooksPath` = `.githooks` (`pre-commit`, `pre-push`, `commit-msg`)
- **CI workflows:** `.github/workflows/ci.yml` + `.github/workflows/trust-lint.yml` (job `Lint`)
- **Adapter:** `pattern` (`trust-kit.pattern.config.json`, `trust-baseline.pattern.json`, `config-snapshot.pattern.json`)
- **Debt line:** `debt: 68 violations across 1 rule (delta vs baseline: 0)`
- **Gate proofs (`prove-gate.mjs --repo .`):** **21 passed, 0 failed**, 2 N/A (`disable-comment`, `format-enforced`)
- **Not yet verified:** Interactive GUI window rendering on X11/Wayland display (headless terminal session; binary `./target/debug/harpia-desktop` compiled and linked against `webkit2gtk-4.1` with zero warnings; launch interactively with `pnpm dev`).
