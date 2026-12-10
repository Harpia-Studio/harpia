# Contributing to Harpia Studio

Thank you for your interest in contributing to **Harpia Studio**! Whether you are fixing a bug, improving documentation, proposing an architecture change, or building a new feature, your contributions are welcome.

By participating in this project, you agree to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md).

---

## Ways to Contribute

- **Report bugs** using our [Bug Report template](./.github/ISSUE_TEMPLATE/bug_report.yml).
- **Propose features or architectural improvements** using our [Feature Request template](./.github/ISSUE_TEMPLATE/feature_request.yml).
- **Submit Pull Requests** for open issues, documentation improvements, or tests.
- **Review PRs** and help test across macOS, Windows, and Linux.

---

## Branch & Commit Workflow

1. **Fork** the repository and create your branch from `main`.
2. Use descriptive branch names with a clear prefix:
   - `feat/<short-description>` — new feature
   - `fix/<short-description>` — bug fix
   - `docs/<short-description>` — documentation only
   - `refactor/<short-description>` — code restructuring without behavior change
   - `chore/<short-description>` — tooling, CI, or maintenance
3. Follow **[Conventional Commits](https://www.conventionalcommits.org/)** for commit messages:
   - `feat(pty): add resize debounce for xterm sessions`
   - `fix(worktree): clean up stale lockfile on aborted checkout`
   - `docs(readme): clarify Rust core crate responsibilities`
4. Keep pull requests focused and small. If you are planning a large architectural change, open an issue first to align on the design.

---

## Code Style & Quality Standards

### Rust (`crates/`, `src-tauri/`)

- Format all code with `cargo fmt`.
- Ensure zero warnings from `cargo clippy --all-targets --all-features -- -D warnings`.
- Prefer explicit error types (`thiserror` in library crates, `anyhow` at application boundaries) — avoid `.unwrap()` and `.expect()` in production paths.
- Keep async I/O non-blocking on Tokio; offload blocking filesystem or git operations with `tokio::task::spawn_blocking`.
- Write unit and integration tests for core worktree, PTY, and IPC logic.

### TypeScript & React (`src-frontend/`, `packages/`)

- Strict TypeScript (`strict: true`); avoid `any`.
- Format and lint consistently (Biome / ESLint + Prettier as configured in the repo).
- Keep UI components accessible, keyboard-first, and aligned with the Harpia dark design system (`#0F1115` charcoal base, `#D9531E` rust-orange accent).
- Keep business logic and OS/git/PTY operations in Rust; keep the React frontend thin and reactive via Zustand and Tauri IPC.

---

## Pull Request Checklist

Before requesting a review, verify that:

- [ ] Your branch is up to date with `main`.
- [ ] All Rust and frontend checks, linters, and tests pass locally.
- [ ] New behavior is covered by tests where applicable.
- [ ] Documentation is updated if public APIs, CLI flags, or architecture changed.
- [ ] The PR description clearly explains **what** changed, **why**, and **how** it was tested.

---

## License

By contributing to Harpia Studio, you agree that your contributions will be licensed under the **Apache License 2.0**.
