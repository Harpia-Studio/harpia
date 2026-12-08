---
name: harpia-cli-vault
description: Use Harpia Studio's sealed CLI Vault, Scoped Secrets (Folder > Project > Global), API Keys Gateway and OS Secret Shield (Bubblewrap / Seatbelt) without ever reading raw secrets.
---

# Harpia CLI Vault & Secret Shield

1. Discover profiles: `harpia cli list`
2. Run authenticated CLIs without exposing tokens: `harpia cli run --profile <name> -- <args...>`
3. Inspect scoped secret names: `harpia secrets list`
4. Verify OS sandbox posture: `harpia shield check --path <path>`
