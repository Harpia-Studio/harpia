# CLI reference (`harpia`)

The `harpia` command runs and manages Harpia servers, background services, remote access, threads, workflows, and diagnostics. Run `harpia --help` or `harpia <command> --help` for full flags.

See [Install Harpia](./install.md#command-line) for installation (`curl -fsSL https://getharpia.dev/install.sh | sh`, `irm https://getharpia.dev/install.ps1 | iex`, or `npx harpia@latest`).

## Running and connecting

| Command                          | Description                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `harpia [path]` / `harpia start` | Start a foreground server and open the web app (optionally in a project directory).                                                  |
| `harpia serve`                   | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                         |
| `harpia app [path]`              | Open a directory as a project/thread in the running desktop app.                                                                     |
| `harpia up`                      | Interactive setup for remote access (Harpia Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `harpia connect`                 | Manage Harpia Connect (`harpia connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                 |
| `harpia status`                  | Show how other devices can reach this host (`--json`).                                                                               |
| `harpia pair`                    | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                        |

## Background service and updates

| Command                   | Description                                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harpia service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `harpia update [version]` | Update `harpia` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                                |
| `harpia install`          | Install this version as the `harpia` command. To install the background service, run `harpia service install`.                                      |
| `harpia uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.harpia/userdata` and `service.env`).                                    |

## Threads, projects, and workflows

| Command           | Description                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `harpia thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-harpia-thread). |
| `harpia project`  | Manage projects on the host (e.g. `harpia project add <path> --track <folder>`).                                                                                                                                               |
| `harpia workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                         |

## Environments, auth, themes, and policy

| Command              | Description                                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harpia environment` | Name this environment on every device (`harpia environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `harpia auth`        | Manage pairing codes, sessions, and Harpia Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `harpia theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                       |
| `harpia policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                                 |

## Diagnostics and maintenance

| Command                | Description                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| `harpia doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `harpia browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `harpia trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `harpia triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Harpia triage playbook.                |
| `harpia feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
