---
name: harpia-cli
description: Operate Harpia Studio worktrees, terminals, repos, automations, browser sessions, sealed CLI Vault, sealed secrets, API keys and OS Secret Shield through the `harpia` CLI.
---

# Harpia CLI Skill

Use `harpia` to control Harpia Studio workspaces, terminals, git workflows, sealed vault profiles, and automation tools without reading raw credentials.

## Common Commands
- `harpia info --json`
- `harpia project list`
- `harpia worktree list` / `harpia worktree create`
- `harpia terminal list` / `harpia terminal create` / `harpia terminal send`
- `harpia cli list` / `harpia cli run --profile <name> -- <args...>`
- `harpia secrets list` / `harpia secrets resolve`
- `harpia doctor --bundle`
