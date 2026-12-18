# Security Policy

## Supported Versions

Harpia Studio is in active development. Security fixes are applied to the latest `main` branch and the most recent preview / release channel builds.

| Version                 | Supported |
| :---------------------- | :-------- |
| Latest release / `main` | Yes       |
| Older snapshots         | No        |

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, report vulnerabilities privately through GitHub's Private Vulnerability Reporting:

- https://github.com/Harpia-Studio/harpia/security/advisories/new

### High-Priority Security Scope

We especially welcome reports affecting:

- **Vault & Secrets (`apps/server/src/vault`):** AES-256-GCM secret sealing, CLI Vault policy/exfiltration guards, API Key loopback gateway, Agent Secret Shield, Managed Sudo approvals, and audit log integrity.
- **Project Policy & Guardrails (`apps/server/src/policy`):** path containment, policy gate evaluation, Peer Guard enforcement, protected settings, and Git hook guards.
- **Server, Auth & Remote Transport (`apps/server`):** environment authentication, pairing tokens, WebSocket/RPC scope enforcement, MCP authorization, and provider process isolation.
- **Desktop Shell (`apps/desktop`):** Electron IPC boundaries, protocol handling (`harpia://`), and auto-update verification.

### What to Expect

- **Acknowledgment:** within 48 hours.
- **Initial triage & severity assessment:** within 5 business days.
- **Coordinated disclosure:** we will work with you on a fix and credit you in the security advisory (unless you prefer to remain anonymous).
