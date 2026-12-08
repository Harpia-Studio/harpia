#!/usr/bin/env node
/**
 * ratchet.mjs: the generic gate. Runs the repo's linter through an adapter and compares the result with the
 * baseline (default trust-baseline.json). Every rule is an error; old violations are frozen; new code must
 * pass; the baseline only shrinks (guard-baseline.mjs checks its history, config-snapshot.mjs its config).
 *
 * Baseline: { version, enabledRules: [...], violations: { file: { rule: count } }, frozenScopes? }
 *   count > baseline  a NEW violation: fail, printing EVERY diagnostic of that file/rule pair
 *   count < baseline  code got better: the baseline must shrink to match
 *
 * Modes (run from the repo root that holds the kit config):
 *   check       whole repo (CI). Regressions, un-shrunk improvements, rule removal, snapshot loosening or staleness fail.
 *   pre-push    whole repo. Regressions, rule removal and snapshot loosening fail; stale entries only warn
 *               (the working tree may hold other agents' uncommitted fixes).
 *   pre-commit  staged files only. Refuses partially staged files, auto-shrinks and re-stages a tracked baseline,
 *               carries entries across renames (only to a linted path), drops entries of deleted files.
 *   update      whole repo. Shrinks improvements, freezes violations ONLY of rules not yet in enabledRules, and
 *               with --freeze-scope=<prefix|glob> (repeatable) also pairs under that scope the baseline never tracked.
 *               A regression on an already-enforced rule is blocked (exit 1, nothing written). No flag raises a count.
 * Rules doc: `update` regenerates docs/trust-rules.md after writing the baseline; `check`, `pre-push` and `pre-commit` fail when
 * it is missing or stale, or when an enabled rule has no catalog entry (a pre-commit that shrank the baseline regenerates and
 * stages it instead). See lib/rules-doc.mjs and lib/rule-catalog.mjs.
 * Every run prints `debt: <frozen> violations across <n> rules (delta vs baseline: ...)`.
 *
 * Usage: node ratchet.mjs --mode=check|pre-push|pre-commit|update [--config=<file>] [--freeze-scope=<s>]... [--json]
 * Exit: 0 pass, 1 policy failure, 2 setup or tool error (adapter crash, missing config, baseline or root).
 */
import path from 'node:path';
import process from 'node:process';
import { loadAdapter } from './lib/adapter.mjs';
import { freezeNew, readBaseline, rulesWithDebt, shrink, totalViolations, writeBaseline } from './lib/baseline.mjs';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';
import { compare, groupByFileAndRule, netDelta, plural } from './lib/compare.mjs';
import { DEFAULT_CONFIG_FILE, isLintedFile, listGateConfigFiles, loadConfig } from './lib/config.mjs';
import { assertGitRepo, isTracked, git, partiallyStagedFiles, stagedChanges } from './lib/git.mjs';
import { wholeRepoFiles } from './lib/linted-files.mjs';
import { debtLine, formatNewRules, formatPartialStaging, formatRegressions, formatRemovedRules, formatStale, formatStaleWarning } from './lib/report.mjs';
import { RULES_DOC_FILE, describeRulesDocProblem, evaluateRulesDoc } from './lib/rules-doc.mjs';
import { inAnyScope, isCatchAllScope } from './lib/scope.mjs';
import { buildSnapshot, printSnapshotResult, runSnapshotGate } from './config-snapshot.mjs';

const TOOL = 'trust-ratchet';
const MODES = ['check', 'pre-push', 'pre-commit', 'update'];

const HELP = `Usage: node ratchet.mjs --mode=check|pre-push|pre-commit|update [--config=${DEFAULT_CONFIG_FILE}] [--freeze-scope=<prefix|glob>]... [--json]

  check       whole repo (CI): regressions, un-shrunk improvements, rule removal and config loosening fail
  pre-push    whole repo: like check, but stale entries only warn
  pre-commit  staged files: refuses partial staging, shrinks and re-stages the baseline
  update      shrinks improvements, freezes newly enabled rules, never raises an enforced rule
  --freeze-scope  (update only) also freeze pairs under this scope that the baseline never tracked;
                  no "*" means a path prefix, "*" means a glob ("**/" crosses folders)
  --json      print one JSON result on stdout; all human text goes to stderr
Exit: 0 pass, 1 policy failure, 2 setup or tool error.`;

const seconds = (started) => ((Date.now() - started) / 1000).toFixed(1);

/** Runs the adapter and groups its diagnostics. */
async function analyze(adapter, files, whole) {
  const { enabledRules, diagnostics } = await adapter.analyze({ files, whole });
  return { enabledRules, groups: groupByFileAndRule(diagnostics) };
}

function emit(ctx, lines, { error = true } = {}) {
  for (const line of lines) (error ? console.error : ctx.out)(line);
}

function printDebt(ctx, violations, delta, label = '') {
  const line = debtLine({ total: totalViolations(violations), rules: rulesWithDebt(violations), delta, label });
  ctx.out(line);
  ctx.result.debt = { total: totalViolations(violations), rules: rulesWithDebt(violations), delta };
}

/**
 * The rules doc gate (docs/trust-rules.md, see lib/rules-doc.mjs). `write` regenerates it (update mode and a
 * pre-commit that shrank the baseline); otherwise it only checks. A gate config whose name is not a standard one
 * (`trust-kit.config.json`, `trust-kit.<name>.config.json`) is not part of the doc, so there is nothing to check.
 * @returns {Promise<boolean>} true when the doc is current (or was just written)
 */
async function rulesDocGate(ctx, { write }) {
  const { config, result } = ctx;
  if (!listGateConfigFiles(config.cwd).includes(config.configFile)) return true;
  const outcome = await evaluateRulesDoc(config.cwd, { write });
  result.rulesDoc = { status: outcome.status, missing: outcome.missing.map((item) => item.id) };
  const problem = describeRulesDocProblem(outcome, config.cwd);
  if (problem.length > 0) {
    emit(ctx, problem);
    return false;
  }
  if (outcome.status === 'written') ctx.out(`OK ${TOOL}: wrote ${RULES_DOC_FILE}.`);
  return true;
}

async function preCommit(ctx) {
  const { config, adapter, result } = ctx;
  const started = Date.now();
  const baselinePath = path.resolve(config.cwd, config.baselineFile);
  const baseline = readBaseline(baselinePath);

  const linted = [];
  const deleted = [];
  const renames = [];
  for (const change of stagedChanges(config.cwd)) {
    if (change.status === 'D') deleted.push(change.path);
    else {
      if (change.status === 'R') renames.push({ from: change.from, to: change.path });
      if (isLintedFile(config, change.path)) linted.push(change.path);
    }
  }

  const partial = partiallyStagedFiles(linted, config.cwd);
  if (partial.length > 0) {
    emit(ctx, formatPartialStaging(partial));
    result.partiallyStaged = partial;
    return 1;
  }

  for (const { from, to } of renames) {
    if (baseline.violations[from] && isLintedFile(config, to) && !baseline.violations[to]) baseline.violations[to] = baseline.violations[from];
    delete baseline.violations[from];
  }
  for (const file of deleted) delete baseline.violations[file];

  let delta = 0;
  let failed = false;
  if (linted.length > 0) {
    const { enabledRules, groups } = await analyze(adapter, linted, false);
    const removed = baseline.enabledRules.filter((rule) => !enabledRules.includes(rule));
    if (removed.length > 0) {
      emit(ctx, formatRemovedRules(removed, config));
      result.removedRules = removed;
      failed = true;
    }
    const { regressions, improvements } = compare(baseline.violations, groups, linted);
    result.regressions = regressions.map(({ file, rule, count, limit }) => ({ file, rule, count, limit }));
    result.improvements = improvements;
    delta = netDelta({ regressions, improvements });
    if (regressions.length > 0) {
      const unenforced = enabledRules.filter((rule) => !baseline.enabledRules.includes(rule));
      emit(ctx, formatRegressions(regressions, config, unenforced));
      failed = true;
    } else {
      shrink(baseline.violations, improvements);
      if (improvements.length > 0) ctx.out(`OK ${TOOL}: ${improvements.length} baseline ${plural(improvements.length, 'entry', 'entries')} shrunk.`);
    }
  }
  printDebt(ctx, baseline.violations, delta, ' (staged files)');
  if (failed) return 1;

  const baselineChanged = writeBaseline(baselinePath, baseline);
  if (baselineChanged && isTracked(config.baselineFile, config.cwd)) git(['add', '--', config.baselineFile], { cwd: config.cwd });
  // A shrunk baseline changes the Frozen column, so the doc is regenerated and staged with it; otherwise it is only checked.
  if (!(await rulesDocGate(ctx, { write: baselineChanged }))) return 1;
  if (baselineChanged && result.rulesDoc?.status === 'written') git(['add', '--', RULES_DOC_FILE], { cwd: config.cwd });
  ctx.out(`OK ${TOOL} pre-commit (${seconds(started)}s): ${linted.length} staged ${plural(linted.length, 'file', 'files')} checked, no new violations.`);
  return 0;
}

async function wholeRepo(ctx) {
  const { config, adapter, mode, result } = ctx;
  const started = Date.now();
  const files = wholeRepoFiles(config, TOOL);
  const baselinePath = path.resolve(config.cwd, config.baselineFile);
  const baseline = readBaseline(baselinePath, { missingOk: mode === 'update' });
  const { enabledRules: enabledNow, groups } = await analyze(adapter, files, true);
  const { regressions, improvements } = compare(baseline.violations, groups);
  result.regressions = regressions.map(({ file, rule, count, limit }) => ({ file, rule, count, limit }));
  result.improvements = improvements;
  const enforced = new Set(baseline.enabledRules);
  const removedRules = baseline.enabledRules.filter((rule) => !enabledNow.includes(rule));
  const newRules = enabledNow.filter((rule) => !enforced.has(rule));
  result.removedRules = removedRules;
  result.newRules = newRules;

  if (mode === 'update') return update(ctx, { baseline, baselinePath, enabledNow, regressions, improvements, removedRules, newRules, files, started });

  let failed = false;
  if (regressions.length > 0) {
    emit(ctx, formatRegressions(regressions, config, newRules));
    failed = true;
  }
  if (removedRules.length > 0) {
    emit(ctx, formatRemovedRules(removedRules, config));
    failed = true;
  }
  const snapshot = await runSnapshotGate({ config, adapter, files, mode });
  result.snapshot = { status: snapshot.status, loosened: snapshot.loosened, stale: snapshot.stale };
  printSnapshotResult(snapshot, { out: ctx.out, err: console.error });
  if (snapshot.failed) failed = true;

  if (improvements.length > 0) {
    if (mode === 'pre-push') emit(ctx, formatStaleWarning(improvements, config));
    else {
      emit(ctx, formatStale(improvements, config));
      failed = true;
    }
  }
  const regressedRules = new Set(regressions.map((item) => item.rule));
  const staleRules = newRules.filter((rule) => !regressedRules.has(rule));
  if (staleRules.length > 0) {
    if (mode === 'pre-push') emit(ctx, [`WARN ${staleRules.length} newly enabled ${plural(staleRules.length, 'rule is', 'rules are')} not recorded in ${config.baselineFile} yet (${staleRules.join(', ')}). Run \`${config.updateCommand}\` before committing, or CI will ask for it.`]);
    else {
      emit(ctx, formatNewRules(staleRules, config));
      failed = true;
    }
  }

  if (!(await rulesDocGate(ctx, { write: false }))) failed = true;

  printDebt(ctx, baseline.violations, netDelta({ regressions, improvements }));
  if (failed) return 1;
  ctx.out(`OK ${TOOL} ${mode} (${seconds(started)}s): no new violations. ${totalViolations(baseline.violations)} legacy ${plural(totalViolations(baseline.violations), 'violation', 'violations')} frozen in ${config.baselineFile}.`);
  return 0;
}

async function update(ctx, { baseline, baselinePath, enabledNow, regressions, improvements, removedRules, newRules, files, started }) {
  const { config, adapter, freezeScopes, result } = ctx;
  const enforced = new Set(baseline.enabledRules);
  const blocked = [];
  const toFreeze = [];
  const scopeFrozen = [];
  for (const regression of regressions) {
    const { file, rule, count } = regression;
    const widened = baseline.violations[file]?.[rule] === undefined && inAnyScope(file, freezeScopes);
    if (enforced.has(rule) && !widened) blocked.push(regression);
    else (enforced.has(rule) ? scopeFrozen : toFreeze).push({ file, rule, count });
  }
  if (blocked.length > 0) {
    emit(ctx, formatRegressions(blocked, config));
    emit(ctx, [`${TOOL}: update never raises an enforced rule, so nothing was written. Fix the ${blocked.length} ${plural(blocked.length, 'pair', 'pairs')} above and run update again.`, '']);
    printDebt(ctx, baseline.violations, netDelta({ regressions, improvements }));
    return 1;
  }
  const before = totalViolations(baseline.violations);
  // Build the snapshot first: an adapter failure must exit 2 before anything is written.
  const snapshot = await buildSnapshot(config, adapter, files);
  shrink(baseline.violations, improvements);
  const frozenNew = freezeNew(baseline.violations, toFreeze);
  const frozenScoped = freezeNew(baseline.violations, scopeFrozen);
  baseline.enabledRules = enabledNow;
  baseline.frozenScopes = [...new Set([...baseline.frozenScopes, ...freezeScopes])];
  writeBaseline(baselinePath, baseline);
  ctx.out(`${TOOL} update (${seconds(started)}s): ${improvements.length} ${plural(improvements.length, 'entry', 'entries')} shrunk; ${newRules.length} newly enforced ${plural(newRules.length, 'rule', 'rules')}, ${frozenNew} of their ${plural(frozenNew, 'violation', 'violations')} frozen.`);
  for (const rule of newRules) {
    const entries = toFreeze.filter((item) => item.rule === rule);
    if (entries.length === 0) continue;
    ctx.out(`  FROZEN    ${rule}: ${entries.reduce((sum, item) => sum + item.count, 0)} violation(s) in ${entries.length} file(s)`);
  }
  for (const rule of removedRules) ctx.out(`  LOOSENED  ${rule}: no longer enforced (removed from enabledRules); guard-baseline rejects this in CI`);
  if (scopeFrozen.length > 0) {
    ctx.out(`  LOOSENED  --freeze-scope ${freezeScopes.join(', ')}: froze ${frozenScoped} violation(s) of already-enforced rules in ${new Set(scopeFrozen.map((item) => item.file)).size} file(s)`);
  }
  const gate = await runSnapshotGate({ config, adapter, files, mode: 'update', current: snapshot });
  result.snapshot = { status: gate.status, loosened: gate.loosened, stale: gate.stale };
  printSnapshotResult(gate, { out: ctx.out, err: console.error });
  const docCurrent = await rulesDocGate(ctx, { write: true });
  printDebt(ctx, baseline.violations, totalViolations(baseline.violations) - before);
  return docCurrent ? 0 : 1;
}

/**
 * CLI entry.
 * @param {string[]} argv arguments after the script name
 * @param {string} cwd repo root
 * @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv, { tool: TOOL, values: ['mode', 'config'], lists: ['freeze-scope'], flags: ['json', 'help'] });
  if (args.flags.help) {
    console.log(HELP);
    return 0;
  }
  const mode = args.values.mode;
  if (!MODES.includes(mode)) throw new KitError(`${TOOL}: pass --mode=check, --mode=pre-push, --mode=pre-commit or --mode=update`, 2);
  const freezeScopes = args.lists['freeze-scope'];
  if (freezeScopes.length > 0 && mode !== 'update') throw new KitError(`${TOOL}: --freeze-scope is only valid with --mode=update`, 2);
  for (const scope of freezeScopes) {
    if (isCatchAllScope(scope)) throw new KitError(`${TOOL}: --freeze-scope "${scope}" matches every path. Name the folder or glob that was widened (for example "test/" or "**/*.controller.ts").`, 2);
  }
  const json = args.flags.json;
  const result = { tool: TOOL, mode, config: null, ok: true, exitCode: 0, regressions: [], improvements: [], removedRules: [], newRules: [], snapshot: null, debt: null, rulesDoc: null };
  try {
    const config = loadConfig(cwd, args.values.config ?? DEFAULT_CONFIG_FILE);
    result.config = config.configFile;
    assertGitRepo(config.cwd);
    const adapter = await loadAdapter(config);
    const ctx = { config, adapter, mode, freezeScopes, result, out: json ? console.error : console.log };
    const code = mode === 'pre-commit' ? await preCommit(ctx) : await wholeRepo(ctx);
    result.exitCode = code;
    result.ok = code === 0;
    if (json) console.log(JSON.stringify(result));
    return code;
  } catch (error) {
    if (json && error instanceof KitError) console.log(JSON.stringify({ ...result, ok: false, exitCode: error.code, error: error.message }));
    throw error;
  }
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
