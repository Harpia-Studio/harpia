# Contributing to Harpia Studio

Thank you for your interest in contributing to **Harpia Studio**! Whether you are fixing a bug, improving documentation, proposing an architecture change, or building a new feature, your contributions are welcome.

By participating in this project, you agree to abide by our [Code of Conduct](./CODE_OF_CONDUCT.md).

---

## Ways to Contribute

- **Report bugs** using our [Bug Report template](./.github/ISSUE_TEMPLATE/bug_report.yml).
- **Propose features or architectural improvements** using our [Feature Request template](./.github/ISSUE_TEMPLATE/feature_request.yml).
- **Submit Pull Requests** for open issues, documentation improvements, or tests.
- **Review PRs** and help test across macOS, Windows, Linux, Web, and Mobile.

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
   - `feat(vault): add temporary single-use secret grant`
   - `fix(worktree): clean up stale lockfile on aborted checkout`
   - `docs(readme): document local development commands`
4. Keep pull requests focused and small. If you are planning a large architectural change, open an issue first to align on the design.

---

## Code Style & Quality Standards

- **TypeScript & Effect (`apps/server`, `packages/*`):**
  - Strict TypeScript; avoid `any`.
  - Implement server features as Effect services (`Effect.fn("Service.operation")`) with thin transport handlers.
  - Define wire/RPC contracts in `packages/contracts` first.
- **Web, Desktop & Mobile (`apps/web`, `apps/desktop`, `apps/mobile`, `apps/mobile-nitro`):**
  - Keep components accessible, keyboard-first, and React Compiler clean.
  - Run `vp run i18n:generate` / `vp run i18n:check` whenever user-facing copy changes.
  - Place new Harpia-authored Settings panels on their own dedicated page under the **Harpia Features** group in Settings.
- **Verification before opening a PR:**
  - `vp run check` — format, lint, type checks, and Effect rules.
  - `vp run i18n:check` — verify translation catalogs are up to date.
  - `vp test run <affected-files>` — targeted tests for the changed packages.

---

## Pull Request Checklist

Before requesting a review, verify that:

- [ ] Your branch is up to date with `main`.
- [ ] `vp run check` and `vp run i18n:check` pass with zero errors.
- [ ] Relevant unit/integration tests pass locally.
- [ ] Documentation is updated if public APIs, CLI flags, or architecture changed.
- [ ] The PR description clearly explains **what** changed, **why**, and **how** it was tested.

---

## License

By contributing to Harpia Studio, you agree that your contributions will be licensed under the **Apache License 2.0**.
