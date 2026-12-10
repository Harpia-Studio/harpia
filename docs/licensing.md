# Harpia Studio: Licensing & Dependency Compliance Policy

This document defines the open-source licensing rules for **Harpia Studio** and how automated CI checks enforce them on every pull request, push to `main`, and release tag.

---

## 1. Project License

- **License:** [Apache License 2.0](../LICENSE) (`Apache-2.0`)
- **Copyright:** `JOAO PEDRO VIANA FREITAS LTDA (Joao Pster)`
- **Attribution & Notices:**
  - [NOTICE](../NOTICE) carries the required Apache 2.0 attribution notice for Harpia Studio and references upstream third-party notices.
  - [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md) preserves full third-party license texts and copyright notices (including the MIT attribution for Orca, `Copyright (c) 2026 Lovecast Inc.`, and runtime `MPL-2.0` components). It is also bundled into desktop releases as `THIRD_PARTY_LICENSES.txt` and displayed in-app under **Settings → Open Source Licenses**.

---

## 2. Dependency License Policy

All direct and transitive dependencies across both **Rust** (`Cargo.lock`) and **Node/TypeScript** (`pnpm-lock.yaml`) must satisfy a strict SPDX allowlist so Harpia Studio remains safe for both Apache 2.0 redistribution and downstream commercial/enterprise builds.

### Allowed Permissive Licenses (Auto-Approved)

The following SPDX identifiers are allowed unconditionally (including dual-licensed expressions such as `MIT OR Apache-2.0` or `MIT OR GPL-3.0-only` where a permissive option can be elected):

- `Apache-2.0`, `Apache-2.0 WITH LLVM-exception`
- `MIT`, `MIT-0`
- `BSD-2-Clause`, `BSD-3-Clause`
- `ISC`, `0BSD`, `Zlib`, `BSL-1.0`
- `CC0-1.0`, `CC-BY-4.0`, `Unlicense`, `BlueOak-1.0.0`, `CDLA-Permissive-2.0`
- `Unicode-3.0`, `Unicode-DFS-2016`
- `OFL-1.1` (fonts only, with font license text preserved)

### Weak File-Level Copyleft (`MPL-2.0`): Explicit Approval Required

`MPL-2.0` is a **file-level** weak copyleft license and is legally compatible with Apache 2.0 and commercial binaries **as long as the MPL-2.0 source files are unmodified and their source availability + license notice are preserved**.

Because any new `MPL-2.0` dependency carries attribution obligations, **new `MPL-2.0` dependencies fail CI by default** until reviewed and explicitly added to `APPROVED_MPL_PACKAGES` in [`scripts/check-licenses.mjs`](../scripts/check-licenses.mjs):

- **Build-time only** (e.g., `lightningcss`, `cssparser`/`selectors` via `tauri-build` proc-macros): does not ship in the distributed binary; still explicitly listed for visibility.
- **Runtime statically linked** (e.g., `option-ext` via `dirs-sys`): **must** have an attribution entry with the `MPL-2.0` notice and upstream source URL in [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md). The license gate verifies this automatically and fails if the attribution is removed.

### Blocked Licenses (Hard Fail in CI)

Any dependency whose only usable license option falls into the following categories is **rejected automatically**:

- Strong copyleft: `GPL-*`, `AGPL-*`
- Weak library copyleft without a permissive `OR` alternative: `LGPL-*`, `EPL-*`, `EUPL-*`
- Source-available / non-OSI restrictions: `SSPL-*`, `BUSL-*`, `Commons-Clause`
- Proprietary, `UNLICENSED`, or missing/unparseable license metadata

*(Note: Compound `AND` expressions such as `MIT AND GPL-3.0-only` require satisfying **both** licenses and are therefore blocked.)*

---

## 3. Running & Enforcing the Gate

### Locally

```bash
# Run full license audit (root files + all Rust crates + all pnpm packages)
pnpm license:check

# Run negative-control self-test proving disallowed licenses are blocked
pnpm license:self-test
```

`pnpm license:check` is also part of `pnpm verify`.

### CI / Main Deploy Enforcement

[`.github/workflows/license-check.yml`](../.github/workflows/license-check.yml) runs automatically on:
- Every `pull_request` targeting `main`
- Every `push` to `main`
- Every release tag (`v*`)
- Manual `workflow_dispatch`

If a new dependency violates this policy, the workflow fails and prints the exact ecosystem, package name, version, SPDX expression, and remediation reason.

### Resolving a Failure

1. **Strong copyleft or proprietary dependency:** replace it with a permissively licensed alternative before merging.
2. **New `MPL-2.0` dependency:** confirm whether it is build-time or runtime. If runtime and unmodified, add its attribution + source URL to [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md) and register it in `APPROVED_MPL_PACKAGES` in [`scripts/check-licenses.mjs`](../scripts/check-licenses.mjs).
3. **New permissive SPDX identifier (e.g., a standard OSI permissive license not yet listed):** verify compatibility with Apache 2.0 and add it to `ALLOWED_PERMISSIVE` in [`scripts/check-licenses.mjs`](../scripts/check-licenses.mjs).
