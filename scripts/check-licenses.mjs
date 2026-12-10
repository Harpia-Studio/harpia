#!/usr/bin/env node
/**
 * Harpia Studio: Zero-dependency License Compliance Gate
 *
 * Audits:
 *   1. Root licensing files (LICENSE, NOTICE, THIRD_PARTY_LICENSES.md) & manifests (Apache-2.0)
 *   2. All transitive Rust crates via `cargo metadata --format-version 1`
 *   3. All transitive Node/JS packages via `pnpm licenses list --json`
 *
 * Policy:
 *   - Strict SPDX allowlist for permissive licenses compatible with Apache-2.0
 *     and commercial distribution.
 *   - Weak file-level copyleft (MPL-2.0) is allowed ONLY for explicitly vetted
 *     packages; runtime MPL-2.0 packages must also be attributed in
 *     THIRD_PARTY_LICENSES.md.
 *   - Strong copyleft (GPL, AGPL, LGPL-only, SSPL, BUSL), proprietary, or
 *     missing licenses fail closed with exit code 1.
 *
 * Usage:
 *   node scripts/check-licenses.mjs
 *   node scripts/check-licenses.mjs --self-test
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();

const ALLOWED_PERMISSIVE = new Set([
  "0BSD",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC-BY-4.0",
  "CC0-1.0",
  "CDLA-Permissive-2.0",
  "ISC",
  "MIT",
  "MIT-0",
  "OFL-1.1",
  "Unicode-3.0",
  "Unicode-DFS-2016",
  "Unlicense",
  "Zlib",
]);

/**
 * Explicitly vetted MPL-2.0 packages (file-level weak copyleft).
 * Any NEW MPL-2.0 dependency will fail CI until reviewed and added here.
 * Packages with `runtime: true` must also be attributed in THIRD_PARTY_LICENSES.md.
 */
const APPROVED_MPL_PACKAGES = {
  // Rust runtime dependency (transitive via `dirs` / `tauri`)
  "rust:option-ext": { runtime: true, reason: "Transitive via dirs-sys; unmodified file-level MPL-2.0" },
  // Rust build-time / proc-macro only (via `tauri-build` / `tauri-macros` -> `dom_query`)
  "rust:cssparser": { runtime: false, reason: "Build-time only via tauri-utils/dom_query" },
  "rust:cssparser-macros": { runtime: false, reason: "Build-time proc-macro via cssparser" },
  "rust:dtoa-short": { runtime: false, reason: "Build-time only via cssparser" },
  "rust:selectors": { runtime: false, reason: "Build-time only via tauri-utils/dom_query" },
  // Node build-time CSS bundler (Tailwind CSS v4)
  "node:lightningcss": { runtime: false, reason: "Build-time CSS bundler for Tailwind CSS v4" },
  "node:lightningcss-linux-x64-gnu": { runtime: false, reason: "Build-time platform binary for lightningcss" },
  "node:lightningcss-linux-x64-musl": { runtime: false, reason: "Build-time platform binary for lightningcss" },
  "node:lightningcss-linux-arm64-gnu": { runtime: false, reason: "Build-time platform binary for lightningcss" },
  "node:lightningcss-linux-arm64-musl": { runtime: false, reason: "Build-time platform binary for lightningcss" },
  "node:lightningcss-darwin-arm64": { runtime: false, reason: "Build-time platform binary for lightningcss" },
  "node:lightningcss-darwin-x64": { runtime: false, reason: "Build-time platform binary for lightningcss" },
  "node:lightningcss-win32-x64-msvc": { runtime: false, reason: "Build-time platform binary for lightningcss" },
  "node:lightningcss-win32-arm64-msvc": { runtime: false, reason: "Build-time platform binary for lightningcss" },
};

/**
 * Normalize legacy slash separators (e.g., "MIT/Apache-2.0") into SPDX "OR"
 * while preserving parentheses and WITH clauses.
 */
function tokenizeSpdx(expr) {
  const normalized = String(expr)
    .replace(/\s*\/\s*/g, " OR ")
    .trim();
  const tokens = [];
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
    let j = i;
    while (j < normalized.length && !/[\s()]/.test(normalized[j])) {
      j++;
    }
    const word = normalized.slice(i, j);
    if (word === "AND" || word === "OR" || word === "WITH") {
      tokens.push({ type: word, value: word });
    } else {
      tokens.push({ type: "ID", value: word });
    }
    i = j;
  }
  return tokens;
}

/**
 * Recursive-descent SPDX expression parser:
 *   expr := orExpr
 *   orExpr := andExpr ("OR" andExpr)*
 *   andExpr := primary ("AND" primary)*
 *   primary := "(" expr ")" | ID ("WITH" ID)?
 */
function parseSpdx(expr) {
  const tokens = tokenizeSpdx(expr);
  if (tokens.length === 0) return null;
  let pos = 0;

  function peek() {
    return tokens[pos];
  }
  function consume(expectedType) {
    const tok = tokens[pos];
    if (!tok || (expectedType && tok.type !== expectedType)) {
      return null;
    }
    pos++;
    return tok;
  }

  function parseOr() {
    let left = parseAnd();
    if (!left) return null;
    while (peek()?.type === "OR") {
      consume("OR");
      const right = parseAnd();
      if (!right) return null;
      left = { op: "OR", left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parsePrimary();
    if (!left) return null;
    while (peek()?.type === "AND") {
      consume("AND");
      const right = parsePrimary();
      if (!right) return null;
      left = { op: "AND", left, right };
    }
    return left;
  }

  function parsePrimary() {
    if (peek()?.type === "(") {
      consume("(");
      const inner = parseOr();
      if (!inner || !consume(")")) return null;
      return inner;
    }
    const id = consume("ID");
    if (!id) return null;
    if (peek()?.type === "WITH") {
      consume("WITH");
      const exc = consume("ID");
      if (!exc) return null;
      return { op: "LIC", id: `${id.value} WITH ${exc.value}` };
    }
    return { op: "LIC", id: id.value };
  }

  const ast = parseOr();
  if (!ast || pos !== tokens.length) return null;
  return ast;
}

/**
 * Evaluates whether an SPDX AST is satisfied under our policy.
 * Returns { ok: boolean, usedMpl: boolean, deniedIds: string[] }.
 */
export function evaluateLicense(expr, pkgId, thirdPartyText) {
  if (!expr || typeof expr !== "string" || expr.trim() === "" || expr === "NONE") {
    return { ok: false, usedMpl: false, reason: "Missing license metadata" };
  }

  const ast = parseSpdx(expr);
  if (!ast) {
    return { ok: false, usedMpl: false, reason: `Unparseable SPDX expression: "${expr}"` };
  }

  const mplApproval = APPROVED_MPL_PACKAGES[pkgId];

  function evalNode(node) {
    if (node.op === "LIC") {
      if (ALLOWED_PERMISSIVE.has(node.id)) {
        return { ok: true, usedMpl: false, missing: [] };
      }
      if (node.id === "MPL-2.0" && mplApproval) {
        return { ok: true, usedMpl: true, missing: [] };
      }
      return { ok: false, usedMpl: false, missing: [node.id] };
    }
    if (node.op === "OR") {
      const l = evalNode(node.left);
      const r = evalNode(node.right);
      if (l.ok && !l.usedMpl) return l;
      if (r.ok && !r.usedMpl) return r;
      if (l.ok) return l;
      if (r.ok) return r;
      return { ok: false, usedMpl: false, missing: [...l.missing, ...r.missing] };
    }
    if (node.op === "AND") {
      const l = evalNode(node.left);
      const r = evalNode(node.right);
      if (l.ok && r.ok) {
        return { ok: true, usedMpl: l.usedMpl || r.usedMpl, missing: [] };
      }
      return { ok: false, usedMpl: false, missing: [...l.missing, ...r.missing] };
    }
    return { ok: false, usedMpl: false, missing: ["UNKNOWN"] };
  }

  const res = evalNode(ast);
  if (!res.ok) {
    const uniq = [...new Set(res.missing)].join(", ");
    return { ok: false, usedMpl: false, reason: `Disallowed license(s): ${uniq} (expression: "${expr}")` };
  }

  if (res.usedMpl && mplApproval?.runtime) {
    const pkgName = pkgId.split(":").slice(1).join(":");
    if (!thirdPartyText || !thirdPartyText.includes(pkgName) || !thirdPartyText.includes("MPL-2.0")) {
      return {
        ok: false,
        usedMpl: true,
        reason: `Runtime MPL-2.0 package "${pkgName}" must be attributed with MPL-2.0 notice in THIRD_PARTY_LICENSES.md`,
      };
    }
  }

  return { ok: true, usedMpl: res.usedMpl };
}

function checkRootCompliance() {
  const errors = [];
  for (const requiredFile of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.md"]) {
    if (!fs.existsSync(path.join(ROOT, requiredFile))) {
      errors.push(`Missing required root compliance file: ${requiredFile}`);
    }
  }

  const licenseText = fs.existsSync(path.join(ROOT, "LICENSE"))
    ? fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8")
    : "";
  if (!licenseText.includes("Apache License") || !licenseText.includes("Version 2.0, January 2004")) {
    errors.push("Root LICENSE does not contain Apache License Version 2.0");
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  if (rootPkg.license !== "Apache-2.0") {
    errors.push(`Root package.json license must be "Apache-2.0" (found: ${JSON.stringify(rootPkg.license)})`);
  }

  const rootCargo = fs.readFileSync(path.join(ROOT, "Cargo.toml"), "utf8");
  if (!/license\s*=\s*"Apache-2\.0"/.test(rootCargo)) {
    errors.push('Root Cargo.toml [workspace.package] must declare license = "Apache-2.0"');
  }

  return errors;
}

function auditRust(thirdPartyText) {
  const stdout = execFileSync("cargo", ["metadata", "--format-version", "1"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const data = JSON.parse(stdout);
  const ws = new Set(data.workspace_members);
  const violations = [];
  let total = 0;

  for (const pkg of data.packages) {
    if (ws.has(pkg.id)) {
      if (pkg.license !== "Apache-2.0") {
        violations.push({
          ecosystem: "rust-workspace",
          pkg: `${pkg.name}@${pkg.version}`,
          license: pkg.license || "NONE",
          reason: `Workspace crate must be licensed under Apache-2.0`,
        });
      }
      continue;
    }
    total++;
    const expr = pkg.license || (pkg.license_file ? `FILE:${pkg.license_file}` : "NONE");
    const check = evaluateLicense(expr, `rust:${pkg.name}`, thirdPartyText);
    if (!check.ok) {
      violations.push({
        ecosystem: "rust",
        pkg: `${pkg.name}@${pkg.version}`,
        license: expr,
        reason: check.reason,
      });
    }
  }

  return { total, violations };
}

function auditNode(thirdPartyText) {
  const stdout = execFileSync("pnpm", ["licenses", "list", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const data = JSON.parse(stdout);
  const violations = [];
  let total = 0;

  for (const [licenseExpr, pkgs] of Object.entries(data)) {
    for (const pkg of pkgs) {
      total++;
      const versions = Array.isArray(pkg.versions) ? pkg.versions.join(",") : String(pkg.version ?? "");
      const check = evaluateLicense(licenseExpr, `node:${pkg.name}`, thirdPartyText);
      if (!check.ok) {
        violations.push({
          ecosystem: "node",
          pkg: `${pkg.name}@${versions}`,
          license: licenseExpr,
          reason: check.reason,
        });
      }
    }
  }

  return { total, violations };
}

function runSelfTest() {
  const dummyThirdParty = "option-ext\nLicense: MPL-2.0\n";
  const cases = [
    { name: "Permissive OR", expr: "MIT OR Apache-2.0", pkg: "rust:foo", expectOk: true },
    { name: "Legacy slash", expr: "MIT/Apache-2.0", pkg: "rust:foo", expectOk: true },
    { name: "WITH exception", expr: "Apache-2.0 WITH LLVM-exception", pkg: "rust:foo", expectOk: true },
    { name: "Permissive OR copyleft (safe election)", expr: "MIT OR GPL-3.0-only", pkg: "rust:foo", expectOk: true },
    { name: "Permissive AND copyleft (MUST FAIL)", expr: "MIT AND GPL-3.0-only", pkg: "rust:foo", expectOk: false },
    { name: "GPL-3.0-only (MUST FAIL)", expr: "GPL-3.0-only", pkg: "rust:foo", expectOk: false },
    { name: "AGPL-3.0-only (MUST FAIL)", expr: "AGPL-3.0-only", pkg: "rust:foo", expectOk: false },
    { name: "LGPL-2.1-only (MUST FAIL)", expr: "LGPL-2.1-only", pkg: "rust:foo", expectOk: false },
    { name: "SSPL-1.0 (MUST FAIL)", expr: "SSPL-1.0", pkg: "node:foo", expectOk: false },
    { name: "BUSL-1.1 (MUST FAIL)", expr: "BUSL-1.1", pkg: "node:foo", expectOk: false },
    { name: "Missing license (MUST FAIL)", expr: "NONE", pkg: "rust:foo", expectOk: false },
    { name: "Unapproved MPL-2.0 (MUST FAIL)", expr: "MPL-2.0", pkg: "rust:new-mpl-crate", expectOk: false },
    { name: "Approved runtime MPL-2.0 with attribution", expr: "MPL-2.0", pkg: "rust:option-ext", expectOk: true, tp: dummyThirdParty },
    { name: "Approved runtime MPL-2.0 WITHOUT attribution (MUST FAIL)", expr: "MPL-2.0", pkg: "rust:option-ext", expectOk: false, tp: "" },
  ];

  let failed = 0;
  for (const tc of cases) {
    const res = evaluateLicense(tc.expr, tc.pkg, tc.tp ?? dummyThirdParty);
    if (res.ok !== tc.expectOk) {
      console.error(`FAIL [${tc.name}]: expected ok=${tc.expectOk}, got ok=${res.ok} (${res.reason ?? ""})`);
      failed++;
    }
  }
  if (failed > 0) {
    console.error(`\nLicense checker self-test FAILED (${failed}/${cases.length} failed).`);
    process.exit(1);
  }
  console.log(`OK license checker self-test passed (${cases.length}/${cases.length} cases).`);
}

function main() {
  if (process.argv.includes("--self-test")) {
    runSelfTest();
    return;
  }

  const rootErrors = checkRootCompliance();
  const thirdPartyText = fs.existsSync(path.join(ROOT, "THIRD_PARTY_LICENSES.md"))
    ? fs.readFileSync(path.join(ROOT, "THIRD_PARTY_LICENSES.md"), "utf8")
    : "";

  const rust = auditRust(thirdPartyText);
  const node = auditNode(thirdPartyText);
  const allViolations = [...rust.violations, ...node.violations];

  if (rootErrors.length > 0 || allViolations.length > 0) {
    console.error("LICENSE COMPLIANCE CHECK FAILED\n");
    for (const err of rootErrors) {
      console.error(`  [root] ${err}`);
    }
    for (const v of allViolations) {
      console.error(`  [${v.ecosystem}] ${v.pkg} (${v.license}) -> ${v.reason}`);
    }
    console.error(
      "\nSee docs/licensing.md for allowed SPDX licenses and how to resolve or approve dependencies."
    );
    process.exit(1);
  }

  console.log(
    `OK License compliance check passed (Apache-2.0 root, ${rust.total} Rust crates, ${node.total} Node packages).`
  );
}

main();
