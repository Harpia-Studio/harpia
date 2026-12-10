# Security Policy

## Supported Versions

Harpia Studio is currently in active development toward v1.0. Security fixes are applied to the latest `main` branch and the most recent pre-release / release channel builds.

| Version | Supported |
| :--- | :--- |
| Latest release / `main` | Yes |
| Older snapshots | No |

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, report vulnerabilities privately through GitHub's Private Vulnerability Reporting:

- https://github.com/Harpia-Studio/harpia/security/advisories/new

### High-Priority Security Scope

We especially welcome reports affecting:

- **Vault & Secrets (`crates/harpia-vault`):** secret sealing, CLI Vault policy/exfiltration guards, API Key loopback gateway, file protection (`PreToolUse` / OS Secret Shield), and audit log integrity.
- **Core, Policy Gate & Filesystem (`crates/harpia-core`):** path containment, symlink traversal, MDM managed policy enforcement, agent policy gates, managed sudo approvals, and Git subprocess isolation.
- **Post-Quantum Collaboration Hub (`crates/harpia-hub`):** hybrid post-quantum key exchange (`X25519 + ML-KEM-1024`), hybrid signatures (`Ed25519 + ML-DSA`), E2EE collaboration topics, and session/invite token verification.
- **PTY & Server (`crates/harpia-pty`, `crates/harpia-server`):** daemon authentication, socket permissions, remote WebSocket/SSH transport, and pairing/E2EE.
- **Desktop IPC (`apps/desktop/src-tauri`):** Tauri capability boundaries and command authorization.

### What to Expect

- **Acknowledgment:** within 48 hours.
- **Initial triage & severity assessment:** within 5 business days.
- **Coordinated disclosure:** we will work with you on a fix and credit you in the security advisory (unless you prefer to remain anonymous).
