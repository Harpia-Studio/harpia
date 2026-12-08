# Harpia Studio: Testing Standards

Every test in Harpia must earn its keep by catching real bugs, regressions, or contract drift. Coverage numbers are not a goal; bug-catching signal is.

## 1. The Value Gate (Ask Before Writing Any Test)

Before adding a test, answer two questions:

1. **What realistic bug or regression would make this test fail?**
2. **If I intentionally break the guard or behavior under test, does this test fail loudly?**

If the answer to either question is "no", do not write the test.

## 2. Forbidden Anti-Patterns (Never Write These)

- **Mock-echo / tautological tests:** Configuring a mock to return `X` and asserting the caller received `X`. You only tested the mock library.
- **Implementation mirroring:** Copying the production formula into the test and asserting equality. Use an independent reference calculation, golden fixture, or observable invariant instead.
- **Trivial boilerplate assertions:** Testing language features, derived `Clone`/`Debug`, constant values, or one-line getters with no branching or invariants.
- **Repetitive copy-paste cases:** Writing 10 near-identical tests that differ only by input. Use table-driven tests or property-based tests (`proptest` / `fast-check`).
- **Internal mocking:** Mocking private functions, internal React hooks, or Zustand internals. Mock only at explicit system boundaries (`HarpiaTransport`, OS/external network).
- **Silent/vacuous skips:** Empty tests, skipped assertions, or catching errors without asserting the error code/type.

## 3. High-Signal Test Shapes by Layer

| Layer | Preferred Test Shape | Concrete Practice |
| :--- | :--- | :--- |
| **Protocol & Codecs** (`harpia-protocol`, `packages/protocol`) | Cross-language contract + boundary + property tests | Verify Rust and TypeScript encode/decode identical bytes (big-endian headers, empty/max payloads, truncated/invalid magic/version/opcode). |
| **Rust Core & Persistence** (`harpia-core`, `harpia-pty`, `harpia-vault`) | Real ephemeral OS/DB/Git tests + stateful tests | Use real temp dirs, real `git init` repos, real SQLite WAL databases, and real PTY processes. Test concurrency, crash recovery, idempotency, and fail-closed security paths. |
| **HTTP / WebSocket Server** (`harpia-server`) | `tower::ServiceExt::oneshot` + live ephemeral-port WebSocket E2E | Test routing, status codes, malformed payloads, JSON-RPC errors, and live WebSocket text + binary frames against a real server bound to `127.0.0.1:0`. |
| **CLI** (`harpia-cli`) | Real compiled binary integration tests | Invoke the compiled `harpia` binary against a live `harpia serve` instance and assert exit codes, stdout JSON contracts, and failure modes. |
| **Frontend UI** (`packages/ui`) | Behavioral tests at `HarpiaTransport` boundary | Inject a fake `HarpiaTransport` (never mock internal hooks), drive clicks/inputs semantically, and verify rendered states (success, error recovery, loading, modals). |
| **Desktop & Web E2E** (`apps/desktop`, `apps/web`) | Live dev/serve runtime verification | Run `pnpm dev` / `harpia serve --web-dir apps/web/dist` and verify real transport roundtrips, channel isolation (`prod`/`preview`/`dev`), and zero console/network errors. |

## 4. Negative Control & Regression Rule

- Whenever a real bug is fixed, add one focused regression test that **fails before the fix and passes after**.
- Whenever a security guard, boundary check, or ratchet rule is added, prove it rejects a deliberate violation (negative control).
