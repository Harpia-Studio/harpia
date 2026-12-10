# Harpia Studio: Post-Quantum Security Architecture

This document defines the **Post-Quantum Cryptography (PQC)** standard, threat model, approved primitives, protocol design, and rollout plan for **Harpia Studio** across **Harpia Desktop**, **Harpia Hub Server**, **Harpia Vault**, **Harpia CLI**, and future **Harpia Mobile** and **Harpia Web** clients.

Every agent and contributor designing or modifying networking, authentication, storage, collaboration, updates, or protocol messages MUST follow this standard from the start.

---

## 1. Threat Model

Harpia Studio handles high-value engineering assets: source code, architectural plans, design artifacts, credentials/tokens, team discussions, and autonomous AI agent sessions that can execute code locally.

We defend against two quantum threat classes:

1. **Harvest Now, Decrypt Later (HNDL) [Immediate Threat]:**
   - An adversary recording encrypted traffic (TLS, tunnel/VPN traffic, WebSocket frames) or capturing encrypted backups today can decrypt them once a Cryptographically Relevant Quantum Computer (CRQC) exists.
   - Because classical key exchange (`RSA`, `DH`, `ECDH`, `X25519`, standard WireGuard) is broken by Shor's algorithm, **hybrid post-quantum key establishment is urgent today**, not years from now.
2. **Real-Time Forgery & Impersonation (Future CRQC Threat):**
   - Shor's algorithm breaks classical digital signatures (`RSA`, `ECDSA`, `Ed25519`), enabling forged server identities, forged software updates, and forged teammate messages/approvals.
   - In Harpia Collab, a teammate's decision vote can trigger **AI Auto-Resume** inside a developer's local workspace. Forging a decision vote is equivalent to **remote prompt injection** against an autonomous coding agent.
3. **Grover's Algorithm (Symmetric & Hash Margin):**
   - Grover's algorithm provides at most a quadratic speedup against unstructured search.
   - To preserve at least **128-bit post-quantum security** (and align with NSA CNSA 2.0), Harpia requires **256-bit symmetric keys**, **>= 256-bit CSPRNG token entropy**, and **>= 256-bit / 384-bit cryptographic hashes**.

---

## 2. Core Principles (Non-Negotiable)

1. **Hybrid by Default (Defense in Depth):**
   - Never rely solely on classical public-key algorithms (`X25519`, `Ed25519`, `RSA`) for new protocols.
   - Never rely solely on pure post-quantum lattice algorithms without a classical counterpart until long-term cryptanalytic maturity is universally settled.
   - Always pair **NIST-standardized PQC** with battle-tested classical primitives using a formal combiner:
     - **Key Exchange:** `X25519 + ML-KEM-1024` (or `X25519 + ML-KEM-768` for TLS 1.3 interop), combined via `HKDF-SHA-384` bound to the full transcript. Security holds if **either** primitive remains unbroken.
     - **Digital Signatures:** `Ed25519 + ML-DSA-87` (or `ML-DSA-65` where size-constrained) with a strict **AND verifier** (both signatures must verify).
     - **Stateless Hash-Based Root Fallback:** `SLH-DSA` (NIST FIPS 205) for offline root keys, long-term release signing, and recovery anchors, relying solely on hash assumptions (zero lattice assumptions).
2. **Never Trust Tunnel Termination Alone:**
   - Users can expose `Harpia Hub Server` through **ngrok**, **Tailscale**, Cloudflare Tunnels, or custom reverse proxies.
   - Third-party tunnels may terminate TLS at their edge or use classical Curve25519 WireGuard tunnels.
   - Therefore, Harpia applies **application-layer hybrid PQ channel encryption** and **zero-knowledge E2EE topics** above transport TLS so neither the tunnel provider nor a network recorder can decrypt traffic.
3. **Crypto-Agility from Day One:**
   - Every wire envelope, sealed file, identity key, signature, and password hash MUST carry an explicit **version and algorithm suite identifier** (for example `harpia-pq-v1`, `x25519+mlkem1024`, `ed25519+mldsa87`, `argon2id-v19`, `aes-256-gcm`).
   - Algorithm negotiation MUST be bound into the signed handshake transcript to prevent active downgrade attacks.
4. **No Custom Crypto Math:**
   - Never hand-roll lattice math, elliptic curve arithmetic, AEAD constructions, or non-standard KDF combiners.
   - Keep all cryptographic code isolated in pure Rust crates (`crates/harpia-vault` and a dedicated shared crypto module/crate) with `#![forbid(unsafe_code)]`.
5. **Single Audited Crypto Core Across All Clients:**
   - Harpia Desktop, Harpia Hub Server, and Harpia CLI share the exact same Rust implementation directly.
   - Future Harpia Web and Harpia Mobile clients SHOULD reuse the same Rust crypto core via **WebAssembly (WASM)** or **native FFI (UniFFI / Tauri Mobile)** rather than re-implementing PQC primitives in TypeScript.

---

## 3. Approved Cryptographic Primitives

| Function | Required Primitive (Target Standard) | Standard | Minimum Security Floor | Forbidden |
|---|---|---|---|---|
| **Transport TLS** | TLS 1.3 with `X25519MLKEM768` (prefer `SecP384r1MLKEM1024` when available) + `TLS_AES_256_GCM_SHA384` / `TLS_CHACHA20_POLY1305_SHA256` | RFC 8446, IETF hybrid ML-KEM TLS, NIST FIPS 203 | 128-bit PQ (Category 3+) | TLS <= 1.2, RSA kex, classical-only ECDHE when PQ is available, AES-128 |
| **App-Layer Key Exchange (KEM)** | Hybrid `X25519 + ML-KEM-1024` (or `X25519 + ML-KEM-768` / X-Wing) | NIST FIPS 203 + RFC 7748 | Category 5 (ML-KEM-1024) / Category 3 (ML-KEM-768) | Bare RSA, bare X25519/ECDH, unauthenticated DH |
| **Interactive / Message Signatures** | Hybrid `Ed25519 + ML-DSA-87` (or `Ed25519 + ML-DSA-65`) with AND-verification | NIST FIPS 204 + RFC 8032 | Category 5 / Category 3 | RSA-PKCS1v1.5, SHA-1 signatures, bare Ed25519/ECDSA for long-term trust |
| **Long-Term Root / Release Signing** | `SLH-DSA-SHA2-256s` or `SLH-DSA-SHAKE-256s` (paired with `Ed25519` or `ML-DSA-87`) | NIST FIPS 205 | Category 5, hash-only assumptions | Classical-only code-signing roots |
| **Symmetric Encryption (AEAD)** | `AES-256-GCM` or `XChaCha20-Poly1305` (256-bit key) | NIST SP 800-38D / RFC 8439 | 128-bit PQ (256-bit classical) | AES-128, CBC without Encrypt-then-MAC, ECB, unauthenticated ciphers, nonce reuse |
| **Cryptographic Hash & MAC** | `SHA-384`, `SHA-512`, `SHA3-384`/`SHA3-512`, `BLAKE3` (256-bit), `HMAC-SHA-384` (`SHA-256` acceptable for 256-bit high-entropy token digests & interop) | NIST FIPS 180-4 / FIPS 202 | >= 256-bit digest (prefer 384/512 for CNSA 2.0 collision margin) | MD5, SHA-1, truncated hashes < 256 bits |
| **Key Derivation (KDF)** | `HKDF-SHA-384` (or `HKDF-SHA-512` / `BLAKE3` derive-key) with explicit domain-separation context | RFC 5869 | 256-bit output keys | Raw `H(k || data)` concatenation, unsalted KDFs |
| **Password Hashing** | `Argon2id` (`m >= 64 MiB`, `t >= 3`, `p >= 1`, 16-byte random salt, 32-byte hash) | RFC 9106 | Memory-hard, quantum-resistant margin | Plain hashes, fast hashes, low-iteration PBKDF2, bcrypt (72-byte limit) |
| **Session & Invite Tokens** | >= 256-bit (32 bytes) OS CSPRNG entropy, stored hashed (never plaintext) | OS CSPRNG (`getrandom` / `OsRng`) | 128-bit PQ brute-force resistance | UUIDv4 as security token, < 256-bit tokens, non-crypto RNG |

---

## 4. Layer-by-Layer Security Design

### 4.1 Harpia Hub Server: Transport & Identity Pinning
- **Native PQ TLS 1.3:** `harpia-hub` SHOULD support native TLS 1.3 via `rustls` with a PQ-enabled crypto provider (`aws-lc-rs`, preferring `X25519MLKEM768`) for direct VPS/LAN hosting.
- **Persistent Hybrid Server Identity:** On first boot, every `Harpia Hub Server` generates a persistent hybrid identity keypair (`Ed25519 + ML-DSA-87`) stored sealed at rest.
- **Server Fingerprint in Invite Links:** Invite codes (`harpia-hub://join?url=...&token=...&fp=<sha384>`) and `/hub/join/{token}` include the server's **SHA-384 identity fingerprint**.
- **Trust-On-Join Pinning:** Clients pin the Hub Server's hybrid public key and fingerprint in their sealed local connection profile and fail closed if the server identity changes without explicit owner re-verification.

### 4.2 Application-Layer Hybrid PQ Channel (Anti-HNDL & Tunnel-Safe)
- Even when running behind **ngrok**, **Tailscale**, or HTTP reverse proxies, `Harpia Desktop` / `Harpia Mobile` / `Harpia Web` and `Harpia Hub Server` establish an authenticated application-layer PQ channel:
  1. Server proves identity by signing the ephemeral handshake transcript (`server_eph_x25519_pk`, `server_eph_mlkem1024_pk`, `client_nonce`, `server_nonce`, `suite_id`) with its hybrid identity key (`Ed25519 + ML-DSA-87`).
  2. Client verifies both signatures against the pinned server identity key, encapsulates to both `X25519` and `ML-KEM-1024`, and derives directional keys (`c2s_key`, `s2c_key`) via `HKDF-SHA-384` bound to the full transcript hash.
  3. Frames are encrypted with `AES-256-GCM` (or `ChaCha20-Poly1305`) using strict monotonic 64-bit sequence numbers as nonce/AAD (preventing replay and reordering) and rekeyed periodically (forward secrecy).
- **Device-Bound Proof-of-Possession (PoP):** Authenticated sessions bind to a per-device hybrid keypair so a leaked Bearer token cannot be replayed from an unauthorized machine.

### 4.3 Zero-Knowledge End-to-End Encrypted (E2EE) Topics & Artifacts
- To protect sensitive team discussions, `/ui-explore` HTML artifacts, screenshots, videos, and decisions even if the Hub Server or its disk backup is compromised:
  - **Per-Topic Epoch DEK:** Each E2EE topic uses a 256-bit Data Encryption Key (DEK) per epoch (`epoch = 1, 2, ...`).
  - **Hybrid PQ Key Wrapping:** The Topic DEK is encapsulated individually to each authorized participant's hybrid public key (`X25519 + ML-KEM-1024`).
  - **Forward Secrecy on Member Removal:** Removing a user from a topic or disabling an account increments the topic epoch (`epoch + 1`), generates a fresh 256-bit DEK, and distributes it only to remaining members.
  - **Payload Encryption:** Message bodies, inline HTML artifacts, binary media, and decision comments are encrypted client-side (`AES-256-GCM` / `XChaCha20-Poly1305`) with AAD binding `(hub_id, topic_id, epoch, message_id, sender_id)`.

### 4.4 Hybrid Signed Decisions (Protecting AI Auto-Resume)
- **Critical Invariant:** When `autoResumeSessionId` is enabled on a topic, a teammate's decision triggers local AI execution (`agentSessions.sendTurn`).
- Therefore, decision votes MUST carry the voter's **hybrid PQ signature (`Ed25519 + ML-DSA-87`)** over canonical fields:
  - `(hub_id, topic_id, decision_id, chosen_option_id, comment_sha384, voter_user_id, answered_at_ms)`
- The recipient's `Harpia Desktop` verifies the signature against the teammate's known hybrid public key before auto-resuming the AI session. If verification fails or the voter is not an authorized participant of that topic, auto-resume MUST fail closed and surface a security warning.

### 4.5 Local Secrets & Data at Rest (`crates/harpia-vault`)
- All local private keys (device hybrid PQ identity keys, topic DEKs, Hub session tokens, `hub-connection.json` credentials) MUST be sealed through `crates/harpia-vault` (`HostSecretStore`: `AES-256-GCM` with 256-bit master key + OS Keychain/DPAPI when available, `0o600` files, `0o700` dirs, atomic writes).
- Never persist raw Hub Bearer tokens or PQ private keys in plaintext JSON files.
- Use per-blob random salts with `HKDF-SHA-384` (or `XChaCha20-Poly1305` with 192-bit nonces) whenever encrypting high-volume records to eliminate AES-GCM nonce collision risk.

### 4.6 Memory Hygiene & Constant-Time Discipline
- Wrap all secret keys, KEM shared secrets, passwords, and session tokens in `zeroize::Zeroizing<T>` (or derive `ZeroizeOnDrop`).
- Use `subtle::ConstantTimeEq` for all tag, hash, token, and signature comparisons.
- Never log private keys, tokens, invite secrets, passwords, or decrypted E2EE content in `tracing` logs, error messages, or crash reports.

---

## 5. Approved Rust Crate Stack (Target)

Before adding any new crate to `Cargo.toml`, obtain explicit owner approval and verify exact crate origin, license, and audit status. Target audited crates:

- **KEM (FIPS 203):** `ml-kem` (RustCrypto) + `x25519-dalek` (or `aws-lc-rs` FIPS-validated ML-KEM)
- **Signatures (FIPS 204 & 205):** `ml-dsa` (RustCrypto), `slh-dsa` (RustCrypto), `ed25519-dalek`
- **TLS 1.3 Hybrid PQ:** `rustls` (0.23+) with `aws-lc-rs` crypto provider (`X25519MLKEM768`)
- **Symmetric & Hashes:** `aes-gcm`, `chacha20poly1305`, `sha2` (SHA-384/SHA-512), `sha3`, `blake3`, `hkdf`, `hmac`
- **Password Hashing:** `argon2` (RustCrypto, Argon2id)
- **Hygiene:** `zeroize`, `subtle`, `rand` (`OsRng`)

---

## 6. Current Baseline vs Phased Rollout

### Already Post-Quantum Resistant Today
- `crates/harpia-vault`: `AES-256-GCM` (256-bit key), `HKDF-SHA-256`, `zeroize`, atomic `0o600`/`0o700` file hygiene.
- `crates/harpia-hub`: 256-bit OS CSPRNG session & invite tokens stored SHA-256 hashed, constant-time comparisons, login brute-force rate limiting, strict role checks.
- Workspace-wide `#![forbid(unsafe_code)]` and `unwrap`/`expect`/`panic` denied by Clippy.

### Phased Hardening Roadmap
- **Phase PQ-1 (Immediate Hardening & Storage Sealing):**
  - Seal `hub-connection.json` tokens via `crates/harpia-vault` instead of plaintext JSON.
  - Upgrade Hub password hashing from `PBKDF2-HMAC-SHA256` to `Argon2id` (with transparent upgrade on login) and `HKDF-SHA-384` / `SHA-384` for new derivations and fingerprints.
  - Add versioned `cryptoSuite` / `serverFingerprint` fields in `crates/harpia-protocol`.
- **Phase PQ-2 (Hybrid PQ Server Identity + PQ TLS 1.3 + App-Layer PQ Channel):**
  - Introduce `crates/harpia-crypto` (or module in `harpia-vault`) implementing `X25519+ML-KEM-1024` KEM and `Ed25519+ML-DSA-87` signatures with `HKDF-SHA-384` combiner and `zeroize`.
  - Add persistent Hub Server hybrid identity keypair + SHA-384 fingerprint pinning in invite links (`harpia-hub://join?...&fp=...`).
  - Enable native TLS 1.3 with `X25519MLKEM768` in `harpia-hub` (`rustls` + `aws-lc-rs`).
  - Add hybrid PQ handshake + AEAD framing on `/api/hub/v1/ws` and `/api/hub/v1/collab/rpc` so traffic stays PQ-encrypted even through ngrok or classical tunnels.
- **Phase PQ-3 (Zero-Knowledge E2EE Topics & Hybrid Signed Decisions):**
  - Per-user/device hybrid PQ keypairs (`X25519+ML-KEM-1024` + `Ed25519+ML-DSA-87`).
  - Per-topic epoch DEK wrapping and automatic key rotation on member removal.
  - Mandatory hybrid signature verification on decision votes before triggering local **AI Auto-Resume**.
- **Phase PQ-4 (Hash-Based Release Signing & Cross-Platform WASM/FFI):**
  - `SLH-DSA` + `Ed25519` dual signatures for Harpia Desktop / Hub Server releases and auto-updates.
  - Compile the shared Rust PQ crypto core to WASM (Harpia Web) and native FFI (Harpia Mobile).

---

## 7. Security Testing Requirements

Every cryptographic feature or boundary MUST include negative-control tests proving fail-closed behavior:

1. **Hybrid AND-Enforcement Test:** Tampering with *either* the classical part (`Ed25519`/`X25519`) *or* the PQ part (`ML-DSA`/`ML-KEM`) MUST fail verification/decapsulation.
2. **Downgrade Resistance Test:** Modifying the negotiated `suite_id` in flight MUST abort the handshake.
3. **Server Pinning Test:** Presenting a different server identity key than the pinned invite fingerprint MUST fail closed.
4. **Replay & Reordering Test:** Replaying an older sequence number or swapping `c2s`/`s2c` direction MUST fail AEAD decryption.
5. **AI Auto-Resume Forgery Test:** An unsigned or forged decision event injected by a malicious server MUST be rejected and MUST NOT trigger `agentSessions.sendTurn`.
6. **Epoch Revocation Test:** A removed topic member MUST NOT be able to decrypt messages sent in `epoch + 1`.

---

## 8. Explicit Trust Boundaries (Transparency)

- **Browser Review Links (`/collab/review/{token}`):** Plain browser review pages depend on TLS 1.3 (`X25519MLKEM768`) unless decrypted client-side from a URL `#fragment` key via WASM. High-sensitivity E2EE topics MUST allow owners to disable unauthenticated browser review links and require authenticated Harpia Desktop/Mobile/Web clients.
- **Third-Party AI Providers:** Prompts sent to external LLM APIs (Anthropic, OpenAI, Google, etc.) leave Harpia's cryptographic boundary and depend on each provider's TLS/data policies.
- **OS & Endpoint Compromise:** PQC protects data in transit and sealed data at rest; it does not defend against an already-compromised host OS with root/keylogger access.
