#!/usr/bin/env node
/**
 * guard-baseline.mjs: history guard for the ratchet baseline.
 *
 * The baseline freezes the violations that existed when a rule was turned on. That only works if it can never
 * grow back: otherwise editing one JSON file would make any new error vanish. ratchet.mjs never raises an
 * enforced rule; this guard also catches a hand edit, by comparing the new baseline with the BASE version.
 *
 * Invariants:
 *   1. no rule leaves enabledRules (switching a rule off is the oldest way past a gate);
 *   2. for every file and every rule the base enforced, the count may not grow; a file renamed in this change
 *      (`git diff -M`) inherits its old entries, a new file starts at 0 (counts cannot be moved into a new file);
 *   3. a rule newly added to enabledRules is accepted only when the SAME diff edits a lint config file
 *      (the kit config, any file the kit config names under a *Config or *Manifest key, scope configs,
 *      `.trust-rules.*.json` manifests, the vendored kit VERSION.json, plus `protectedConfigGlobs` regexes);
 *   4. frozenScopes entries never disappear; a NEW entry must not be a catch-all (empty, a dot, only stars,
 *      or anything else matching every path) AND the same diff edits a lint config file; under a trusted new scope
 *      only pairs the base did not track may appear, never a raised tracked count;
 *   5. a baseline that existed at the base may not be deleted (only a missing BASE passes: first introduction);
 *   6. an unknown base sha (shallow clone, wrong sha) exits 2, never read as "no baseline at the base";
 *   7. a gate config file (`trust-kit*.config.json` at the repo root, except the commit config) that existed at the
 *      base may not disappear (a rename to another such file is fine): CI only iterates the configs present, so
 *      deleting a whole secondary gate with its baseline would otherwise go unnoticed.
 *
 * Modes: pre-commit (staged baseline vs HEAD) and ci (working tree vs base).
 * Base sha order: --base, TRUST_BASE_SHA, GITHUB_BASE_SHA, CI_MERGE_REQUEST_DIFF_BASE_SHA,
 * BITBUCKET_PR_DESTINATION_COMMIT, else `git merge-base HEAD <baseRef>` (config `baseRef`, default origin/main).
 * In hooks run it BEFORE the ratchet's pre-commit (the ratchet re-stages the baseline).
 *
 * Usage: node guard-baseline.mjs --mode=pre-commit|ci [--base=<sha>] [--config=<file>] [--json]
 * Exit: 0 pass, 1 baseline grew or guard violation, 2 setup error (unknown base, unreadable baseline).
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseBaseline } from './lib/baseline.mjs';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';
import { DEFAULT_CONFIG_FILE, loadConfig } from './lib/config.mjs';
import { assertGitRepo, changedNames, commitExists, git, normalizePath, renameMap, resolveBaseSha, showAt } from './lib/git.mjs';
import { inAnyScope, isCatchAllScope } from './lib/scope.mjs';

const TOOL = 'guard-baseline';
const MAX_LISTED = 50;

const HELP = `Usage: node guard-baseline.mjs --mode=pre-commit|ci [--base=<sha>] [--config=${DEFAULT_CONFIG_FILE}] [--json]

Fails when the baseline grew, a rule left enabledRules, counts moved into a new file, a scope or rule was added
without a lint config change in the same diff, or the baseline was deleted. pre-commit: staged vs HEAD.
ci: working tree vs the base commit (full history needed; an unknown base exits 2).
Exit: 0 pass, 1 guard violation, 2 setup error.`;

/** Files that configure the gate's rules, independent of the linter: matching one in the diff justifies a new rule or scope. */
const DEFAULT_PROTECTED = [/(^|\/)trust-kit[^/]*\.json$/, /(^|\/)\.trust-rules\.[^/]+\.json$/, /(^|\/)trust-kit\/VERSION\.json$/];

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Regexes of every file whose edit counts as "a lint config change" for this kit config.
 * @param {object} config loaded kit config
 */
export function protectedPatternsOf(config) {
  const named = new Set([config.configFile]);
  for (const [key, value] of Object.entries(config.raw)) {
    if (/(?:Config|Manifest)$/.test(key) && typeof value === 'string') named.add(value);
  }
  for (const scope of config.scopes) named.add(scope.config);
  return [
    ...DEFAULT_PROTECTED,
    ...config.protectedConfigPatterns,
    ...[...named].map((file) => new RegExp(`(^|/)${escapeRegex(normalizePath(file))}$`)),
  ];
}

/**
 * Pure evaluation of the invariants.
 * @param {{base: object, current: object|null, renames: Map<string,string>, changedFiles: string[],
 *          protectedPatterns: RegExp[], baselineFile: string}} input base is a parsed baseline (never null here)
 * @returns {string[]} problems, empty when the change is allowed
 */
export function evaluateGuard({ base, current, renames, changedFiles, protectedPatterns, baselineFile }) {
  if (current === null) return [`${baselineFile} was deleted. The baseline existed at the base and must stay; restore it.`];
  const problems = [];
  const enforced = new Set(base.enabledRules);
  const baseScopes = base.frozenScopes ?? [];
  const currentScopes = current.frozenScopes ?? [];
  const newScopes = currentScopes.filter((scope) => !baseScopes.includes(scope));
  const configChanged = changedFiles.some((file) => protectedPatterns.some((pattern) => pattern.test(file)));
  const trustedScopes = configChanged ? newScopes.filter((scope) => !isCatchAllScope(scope)) : [];

  for (const scope of baseScopes) {
    if (!currentScopes.includes(scope)) problems.push(`frozenScopes: "${scope}" was removed`);
  }
  for (const scope of newScopes) {
    if (isCatchAllScope(scope)) problems.push(`frozenScopes: "${scope}" matches every path; name the folder or glob that was widened`);
  }
  if (newScopes.length > 0 && !configChanged) {
    problems.push(`frozenScopes: new scope(s) ${newScopes.map((scope) => `"${scope}"`).join(', ')} without a lint config change in the same diff (the kit config, a linter config it names, or a rule manifest); a gate is only widened by a config change`);
  }
  for (const rule of current.enabledRules) {
    if (!enforced.has(rule) && !configChanged) problems.push(`${rule}: newly added to enabledRules without a lint config change in the same diff`);
  }
  for (const rule of enforced) {
    if (!current.enabledRules.includes(rule)) problems.push(`${rule}: no longer enforced (removed from enabledRules)`);
  }
  for (const [file, rules] of Object.entries(current.violations)) {
    const before = base.violations[file] ?? base.violations[renames.get(file)] ?? {};
    for (const [rule, count] of Object.entries(rules)) {
      if (!enforced.has(rule)) continue; // newly enforced rule: its legacy violations may be frozen (rule 3 vetted it)
      if (before[rule] === undefined && inAnyScope(file, trustedScopes)) continue; // gate widened over this path in this change
      const allowed = before[rule] ?? 0;
      if (count > allowed) problems.push(`${file}  ${rule}: ${allowed} -> ${count}`);
    }
  }
  return problems;
}

const GATE_CONFIG_NAME = /^trust-kit(?:\.[^/]+)?\.config\.json$/;
const COMMIT_CONFIG_NAME = 'trust-kit.commit.config.json';

/**
 * Gate configs that existed at the base and are gone now (and were not renamed to another gate config).
 * @param {{baseNames: string[], exists: (name: string) => boolean, renames: Map<string,string>}} input
 * @returns {string[]} problems
 */
export function deletedGateConfigs({ baseNames, exists, renames }) {
  const renamedFrom = new Set([...renames].filter(([target]) => GATE_CONFIG_NAME.test(target) && exists(target)).map(([, source]) => source));
  return baseNames
    .filter((name) => GATE_CONFIG_NAME.test(name) && name !== COMMIT_CONFIG_NAME && !exists(name) && !renamedFrom.has(name))
    .map((name) => `${name}: a gate config that existed at the base was deleted. Restore it with its baseline; removing a gate is a decision for a code owner, not a silent diff.`);
}

/** Root file names at a revision, relative to cwd. */
const namesAt = (revision, cwd) => git(['ls-tree', '--name-only', revision, '--', '.'], { cwd }).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/** Parses baseline text at a revision label, or null when absent. */
const parseOrNull = (text, label) => (text === null ? null : parseBaseline(text, label));

/**
 * CLI entry.
 * @param {string[]} argv arguments after the script name
 * @param {string} cwd repo root holding the kit config
 * @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv, { tool: TOOL, values: ['mode', 'config', 'base'], flags: ['json', 'help'] });
  if (args.flags.help) {
    console.log(HELP);
    return 0;
  }
  const mode = args.values.mode;
  if (mode !== 'pre-commit' && mode !== 'ci') throw new KitError(`${TOOL}: pass --mode=pre-commit or --mode=ci`, 2);
  const config = loadConfig(cwd, args.values.config ?? DEFAULT_CONFIG_FILE);
  assertGitRepo(config.cwd);
  const file = config.baselineFile;

  let base;
  let current;
  let renames;
  let changedFiles;
  let baseNames = [];
  let exists;
  if (mode === 'pre-commit') {
    if (commitExists('HEAD', config.cwd)) baseNames = namesAt('HEAD', config.cwd);
    exists = (name) => showAt(null, name, config.cwd) !== null;
    base = commitExists('HEAD', config.cwd) ? parseOrNull(showAt('HEAD', file, config.cwd), `${file} at HEAD`) : null;
    current = parseOrNull(showAt(null, file, config.cwd), `${file} (staged)`);
    renames = renameMap(['--cached'], config.cwd);
    changedFiles = changedNames(['--cached'], config.cwd);
  } else {
    const { sha } = resolveBaseSha({ base: args.values.base, baseRef: config.baseRef, cwd: config.cwd });
    baseNames = namesAt(sha, config.cwd);
    exists = (name) => existsSync(path.resolve(config.cwd, name));
    base = parseOrNull(showAt(sha, file, config.cwd), `${file} at ${sha.slice(0, 12)}`);
    const full = path.resolve(config.cwd, file);
    current = existsSync(full) ? parseBaseline(readFileSync(full, 'utf8'), file) : null;
    renames = renameMap([`${sha}...HEAD`], config.cwd);
    changedFiles = changedNames([`${sha}...HEAD`], config.cwd);
  }

  // No baseline at the base yet: this change is the one that introduces it.
  const problems = base === null ? [] : evaluateGuard({ base, current, renames, changedFiles, protectedPatterns: protectedPatternsOf(config), baselineFile: file });
  problems.push(...deletedGateConfigs({ baseNames, exists, renames }));
  if (args.flags.json) console.log(JSON.stringify({ tool: TOOL, mode, ok: problems.length === 0, problems }));
  if (problems.length === 0) return 0;

  console.error(`\nFAIL ${file} grew or was weakened. The baseline may only shrink.\n`);
  for (const problem of problems.slice(0, MAX_LISTED)) console.error(`  ${problem}`);
  if (problems.length > MAX_LISTED) console.error(`  ... and ${problems.length - MAX_LISTED} more`);
  console.error(['', 'New code must satisfy the rules. Fix the root cause the lint error names; do not edit the baseline, turn a rule off or widen a scope to hide it.', ''].join('\n'));
  return 1;
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
