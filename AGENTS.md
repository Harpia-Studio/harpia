# Harpia Studio — Agent Instructions

## Project

**Harpia Studio** (`github.com/Harpia-Studio/harpia`, `getharpia.dev`) is an open-source, cross-platform **Agent Development Environment (ADE)** for orchestrating multiple autonomous AI coding agents in parallel.

- **Core:** Rust + Tauri v2 (Tokio, `portable-pty`, Git worktrees, native IPC, headless remote server, standalone CLI).
- **UI:** React 19 + TypeScript + Vite + Tailwind CSS v4 + `shadcn/ui` + Zustand + `xterm.js`.
- **Brand:** Dark charcoal (`#0F1115`), pure white, silver-gray, rust-orange (`#D9531E`).
- **Legal entity:** Publicly everything is **Harpia Studio**. Legal copyright belongs to `JOAO PEDRO VIANA FREITAS LTDA (Joao Pster)` in `LICENSE`. Third-party open-source attributions live in `THIRD_PARTY_LICENSES.md` (and in the app's Open Source Licenses screen).

## Architecture Principles

See [`docs/architecture.md`](./docs/architecture.md) for the canonical monorepo layout (`crates/*`, `apps/desktop`, `apps/web`, `packages/protocol`, `packages/ui`) and key decisions:

- Keep business logic, Git/worktree orchestration, PTY management, vault/security, agent runtimes, and remote transport in pure Rust crates (`crates/*`) — keep `apps/desktop/src-tauri` thin.
- Keep `packages/ui` decoupled from Tauri-only APIs behind `HarpiaTransport` (`packages/protocol`) so the same UI works in Desktop and Remote Web (`harpia serve`).
- Shell out to `git` via `tokio::process::Command` (with admission pools and per-repo locks) rather than `libgit2` for mutations.
- Generate TypeScript protocol types from `crates/harpia-protocol` rather than duplicating schemas by hand.
- Keep changes minimal, typed, and well-tested (`cargo fmt`, `cargo clippy`, `cargo test`, TypeScript strict mode).

## Security, Privacy & Agility Principle

Harpia must protect user privacy and repository safety without killing day-to-day developer agility:

- **Gate only critical risks by default:** Out of the box, block or ask only on high-risk actions (secret access, policy/hook self-protection, remote pushes, destructive git commands, pipe-to-shell, and unsolicited repo Markdown writes outside temp/plan folders). Keep heavier OS-level sandboxing (`bwrap` / `sandbox-exec`) surgical and opt-in so builds, tests, Docker, and local tooling stay fast.
- **User-configurable everywhere:** Every guard rule must be configurable globally and per project so teams and individual projects can tighten or relax boundaries cleanly.
- **One-click permanent trust ("Always allow"):** Whenever an approval modal asks the user to authorize an action and permanent persistence is safe, offer an "Always allow" option (per project or globally) that writes a visible, revocable allow rule in Settings so the user is never nagged repeatedly for trusted actions.

## Privacy, Cryptography & Protection

Always prioritize user privacy, cryptography, and defense-in-depth protection wherever it is useful, necessary, and delivers real security value without degrading performance:

- **Seal sensitive data at rest and in memory:** Encrypt secrets, credentials, tokens, policy stores, and sensitive session state with authenticated encryption (`AES-256-GCM` with per-purpose HKDF keys and bound AAD via `harpia-vault::sealing::HostSecretStore`), and wrap sensitive material in `Zeroizing` so plaintext is wiped immediately after use.
- **Post-quantum readiness:** Prefer 256-bit symmetric cryptography (`AES-256-GCM`, `SHA-256`, `HKDF-SHA256`, `HMAC-SHA256`) and Harpia's hybrid post-quantum key exchange/transport primitives wherever key exchange or remote channels are involved.
- **Least privilege & fail-closed boundaries:** Never expose raw credentials, unrestricted elevation (`sudo`), or unvalidated shell interpolation (`sh -c`) to autonomous agents. Enforce structured `argv[]` allowlists, hard denylists, single-use payload-bound approval grants, atomic `0o600` files, and tamper-evident audit logging.
- **Pragmatic performance:** Apply cryptography at security boundaries (vault storage, session credentials, policy integrity, remote transport, audit chains); never add redundant crypto overhead on hot non-sensitive UI or rendering paths.

## Post-Quantum Security Standard

See [`docs/post-quantum-security.md`](./docs/post-quantum-security.md) for the full threat model, approved primitives, protocol specification, and phased rollout. Design every security, auth, transport, vault, sync, update, and collaboration feature to survive **Harvest Now, Decrypt Later (HNDL)** and future **Cryptographically Relevant Quantum Computers (CRQC)** from day one:

- **Hybrid PQC by Default:** Never introduce classical-only public-key protocols (`RSA`, bare `X25519`/`ECDH`, bare `Ed25519`/`ECDSA`) for new key exchange or long-term trust. Pair NIST-standardized PQC with battle-tested classical primitives:
  - **Key Exchange (KEM):** `X25519 + ML-KEM-1024` (NIST FIPS 203; or `X25519MLKEM768` for TLS 1.3 interop) combined via `HKDF-SHA-384` bound to the full transcript.
  - **Digital Signatures:** `Ed25519 + ML-DSA-87` (NIST FIPS 204, or `ML-DSA-65` where size-constrained) with strict **AND verification** (both signatures must verify).
  - **Long-Term Root / Release Signing:** `SLH-DSA` (NIST FIPS 205, stateless hash-based) paired with classical/ML-DSA roots so long-term trust does not rely solely on lattice assumptions.
- **Quantum-Safe Symmetric & Hash Floors (CNSA 2.0 Margin):** Require 256-bit symmetric AEAD (`AES-256-GCM` or `XChaCha20-Poly1305`), >= 256-bit OS CSPRNG entropy for all session/invite tokens (stored hashed, never plaintext), `SHA-384`/`SHA-512`/`BLAKE3` (`SHA-256` minimum for high-entropy token digests), `HKDF-SHA-384` with domain separation, and memory-hard `Argon2id` for password hashing. Never use AES-128, SHA-1, MD5, TLS <= 1.2, or non-crypto RNGs.
- **Never Rely Solely on Tunnel TLS:** Because `Harpia Hub Server` may run behind ngrok, Tailscale, or external proxies that terminate TLS or use classical WireGuard, protect Hub traffic with native PQ TLS 1.3 (`X25519MLKEM768`) **and** application-layer hybrid PQ channel encryption plus zero-knowledge E2EE topics (with per-epoch key rotation on member removal).
- **Authenticate AI Auto-Resume:** Any remote event capable of waking or prompting a local AI agent (such as a Harpia Collab decision vote) MUST be protected by verified hybrid PQ identity signatures (`Ed25519 + ML-DSA`) and pinned server fingerprints (`SHA-384` in invite codes), failing closed on any mismatch.
- **Crypto-Agility & Hygiene:** Version every wire envelope, keypair, signature, and sealed blob with an explicit `suite_id` bound into signed transcripts (downgrade-resistant). Seal all local Hub tokens and private keys through `crates/harpia-vault` (never plaintext JSON), wrap secret material in `zeroize::Zeroizing`, use `subtle::ConstantTimeEq`, keep all crypto in pure Rust (`unsafe_code = "forbid"`, no hand-rolled math), reuse the Rust crypto core across Desktop/Hub/CLI (and WASM/FFI for future Web/Mobile), and write negative-control tests proving fail-closed behavior on tampering, downgrade, replay, and forgery.

## Testing Discipline

See [`docs/testing-standards.md`](./docs/testing-standards.md):

- Evaluate every test for real bug-catching value before writing it; never write tautological, mock-echo, trivial, or repetitive tests.
- Prefer real ephemeral boundaries (temp git repos, SQLite WAL, Axum `oneshot` / ephemeral-port WS, compiled CLI) and mock only at explicit boundaries (`HarpiaTransport`, OS/external network).
- Every bug fix gets a regression test; every security or policy guard gets a negative-control test proving it fails on violation.

## End-of-Milestone Quality Loop

At the end of every milestone, execute this autonomous quality loop before marking the milestone complete:

1. **Three Review Rounds:** Run 3 review rounds using a high-reasoning reviewer model (`pro` / Neon High) to analyze architecture, correctness, security, edge cases, and test quality, and resolve all valid findings with the medium-tier model (Neon Med).
2. **Self-Testing (Dev + Unit + E2E):** Run `pnpm verify`, `sh scripts/lint/run.sh check`, unit/integration/E2E tests, and verify the running app (`pnpm dev` / `harpia serve` + `harpia` CLI) end-to-end autonomously (no need to leave `pnpm dev` open for the user).
3. **Update `BACKLOG.md`:** Always update `BACKLOG.md` at the end of every milestone to check off completed items and keep remaining parity items accurate.
4. **Local Commit Only (Never Push):** Once all review rounds, tests, `BACKLOG.md` updates, and Trust Pyramid gates pass, commit locally with clean Conventional Commits + gitmoji (no AI attribution). Never run `git push` unless the user explicitly asks.

## Local Context

If `AGENTS.local.md` exists at the repository root (gitignored), read it before starting work.
