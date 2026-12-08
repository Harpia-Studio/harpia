#!/usr/bin/env node
/**
 * config-snapshot.mjs: config-bypass guard. Compares the EFFECTIVE linter configuration with a committed snapshot.
 *
 * Why: the ratchet counts violations. Narrowing a rule (override, ignore pattern, plugin removal, severity
 * downgrade, a disable comment) lowers the count without fixing anything, so it looks like progress.
 *
 * An adapter takes part by exporting `describeConfig()` -> `{ values, sets, counts }`; adapters without it are skipped.
 *   values  exact equality (hashes, ignore lists, plugin lists): any difference is a LOOSENING
 *   sets    key -> value maps: a new or changed key is a loosening, a missing key means the snapshot is STALE.
 *           Sets in ENFORCEMENT_SETS read the other way: a new entry only tightens (stale), a removed or changed
 *           entry is a loosening (the effective rules, and the kit's own `roots` and `extensions`)
 *   counts  numbers (disable-directive count): growth is a loosening, shrink is stale
 * The kit adds its own scope to every snapshot: adapter name, `kit.roots`, `kit.extensions`, `kit.excludeContains`,
 * so narrowing the kit config (a dropped root, a new excluded folder) is visible too.
 * Arrays of plain strings or numbers are compared as SETS (tool output order can depend on the checkout path).
 * Files: `config-snapshot.<name>.json`, canonical JSON (sorted keys). Only `update` rewrites it and it prints each
 * LOOSENED entry. Known limit: it cannot stop a human running `update` after loosening; it makes loosening explicit
 * and reviewable (put the snapshot and baseline in CODEOWNERS for a hard gate).
 *
 * Modes: check (loosened or stale fails), pre-push (loosened fails, stale warns), update (rewrite).
 * Usage: node config-snapshot.mjs --mode=check|pre-push|update [--config=<file>] [--json]
 * Exit: 0 ok or skipped, 1 loosened or stale or missing snapshot, 2 setup or adapter error.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { loadAdapter } from './lib/adapter.mjs';
import { canonicalJson, sortKeys } from './lib/canonical-json.mjs';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';
import { DEFAULT_CONFIG_FILE, loadConfig, snapshotFileOf } from './lib/config.mjs';
import { wholeRepoFiles } from './lib/linted-files.mjs';

const TOOL = 'config-snapshot';
const SHOW = 200;
export { snapshotFileOf };

/** Sets whose entries are enforcement: adding one tightens the gate, removing or changing one loosens it. */
export const ENFORCEMENT_SETS = new Set(['rules', 'kit.roots', 'kit.extensions']);

const HELP = `Usage: node config-snapshot.mjs --mode=check|pre-push|update [--config=${DEFAULT_CONFIG_FILE}] [--json]

Compares the effective linter config (adapter describeConfig plus the kit roots, extensions and exclusions) with
config-snapshot.<name>.json. check: loosened or stale fails. pre-push: loosened fails, stale warns.
update: rewrites the snapshot and prints each LOOSENED entry. Exit 0 ok, 1 policy failure, 2 setup or tool error.`;

const show = (value) => {
  const text = canonicalJson(value);
  return text.length > SHOW ? `${text.slice(0, SHOW)}...` : text;
};

const isPrimitive = (item) => typeof item === 'string' || typeof item === 'number';
const byJson = (a, b) => {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
};

/** Deep copy with keys sorted and arrays of plain strings or numbers sorted (set semantics). */
export function normalizeSnapshot(value) {
  if (Array.isArray(value)) {
    const items = value.map(normalizeSnapshot);
    return items.length > 0 && items.every(isPrimitive) ? [...items].sort(byJson) : items;
  }
  if (value && typeof value === 'object') {
    return sortKeys(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeSnapshot(item)])));
  }
  return value;
}

const asSet = (items) => Object.fromEntries(items.map((item) => [item, true]));

/**
 * The effective config of the current tree, or null when the adapter does not describe its config.
 * @returns {Promise<object|null>} `{ adapter, values, sets, counts }`, normalized
 */
export async function buildSnapshot(config, adapter, files) {
  if (typeof adapter.describeConfig !== 'function') return null;
  const described = await adapter.describeConfig({ files });
  const kitSets = {
    'kit.roots': asSet(config.roots),
    'kit.extensions': asSet(config.extensions.length === 0 ? ['*'] : config.extensions),
    'kit.excludeContains': asSet(config.excludeContains),
  };
  return normalizeSnapshot({
    adapter: config.adapter,
    values: { ...(described.values ?? {}), adapter: config.adapter },
    sets: { ...(described.sets ?? {}), ...kitSets },
    counts: described.counts ?? {},
  });
}

/**
 * Pure comparison of a committed snapshot with the current one.
 * @returns {{loosened: string[], stale: string[]}} loosened: the current config is looser; stale: the snapshot has leftovers
 */
export function compareSnapshots(committed, current) {
  const before = normalizeSnapshot(committed);
  const now = normalizeSnapshot(current);
  const loosened = [];
  const stale = [];
  for (const key of new Set([...Object.keys(before.values ?? {}), ...Object.keys(now.values ?? {})])) {
    const was = before.values?.[key];
    const is = now.values?.[key];
    if (canonicalJson(was) !== canonicalJson(is)) loosened.push(`values: ${key} changed: snapshot ${show(was)}, now ${show(is)}`);
  }
  for (const name of new Set([...Object.keys(before.sets ?? {}), ...Object.keys(now.sets ?? {})])) {
    const was = before.sets?.[name] ?? {};
    const is = now.sets?.[name] ?? {};
    const enforcement = ENFORCEMENT_SETS.has(name);
    for (const key of Object.keys(is)) {
      if (!(key in was)) (enforcement ? stale : loosened).push(`${name}: new entry ${key} ${show(is[key])}`);
      else if (canonicalJson(was[key]) !== canonicalJson(is[key])) loosened.push(`${name}: ${key} changed: snapshot ${show(was[key])}, now ${show(is[key])}`);
    }
    for (const key of Object.keys(was)) {
      if (!(key in is)) (enforcement ? loosened : stale).push(`${name}: entry ${key} no longer occurs`);
    }
  }
  for (const name of new Set([...Object.keys(before.counts ?? {}), ...Object.keys(now.counts ?? {})])) {
    const was = before.counts?.[name] ?? 0;
    const is = now.counts?.[name] ?? 0;
    if (is > was) loosened.push(`counts: ${name}: ${was} -> ${is}`);
    else if (is < was) stale.push(`counts: ${name}: ${was} -> ${is}`);
  }
  return { loosened, stale };
}

/** Reads a committed snapshot; null when absent; an unreadable file exits 2. */
export function readSnapshot(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new KitError(`${TOOL}: ${file} is not valid JSON: ${error.message}`, 2);
  }
}

/** Writes the snapshot as canonical pretty JSON with a trailing newline. */
export const writeSnapshot = (file, snapshot) => writeFileSync(file, `${JSON.stringify(sortKeys(snapshot), null, 2)}\n`);

const listed = (entries, limit = 40) => [...entries.slice(0, limit).map((line) => `  ${line}`), ...(entries.length > limit ? [`  ... and ${entries.length - limit} more`] : [])];

/**
 * Evaluates the gate for one config. Never prints; the result carries the lines to print.
 * `update` writes the snapshot (pass `current` when it was built before other writes).
 * @param {{config: object, adapter: object, files: string[], mode: 'check'|'pre-push'|'update', current?: object|null}} input
 * @returns {Promise<{status: 'skipped'|'ok'|'missing'|'loosened'|'stale'|'warned'|'updated', failed: boolean,
 *   loosened: string[], stale: string[], out: string[], err: string[]}>}
 */
export async function runSnapshotGate({ config, adapter, files, mode, current }) {
  const result = { status: 'ok', failed: false, loosened: [], stale: [], out: [], err: [] };
  const snapshot = current === undefined ? await buildSnapshot(config, adapter, files) : current;
  if (snapshot === null) return { ...result, status: 'skipped' };
  const file = snapshotFileOf(config);
  const full = path.resolve(config.cwd, file);
  const committed = readSnapshot(full);

  if (mode === 'update') {
    const diff = committed ? compareSnapshots(committed, snapshot) : { loosened: [], stale: [] };
    writeSnapshot(full, snapshot);
    result.status = 'updated';
    result.loosened = diff.loosened;
    result.stale = diff.stale;
    result.out.push(`config snapshot: ${file} ${committed ? 'rewritten' : 'created'}; ${diff.loosened.length} loosened, ${diff.stale.length} tightened.`);
    for (const line of diff.loosened) result.out.push(`  LOOSENED  ${line}`);
    for (const line of diff.stale) result.out.push(`  tightened ${line}`);
    return result;
  }

  if (committed === null) {
    return { ...result, status: 'missing', failed: true, err: ['', `FAIL ${file} does not exist. Run \`${config.updateCommand}\` and commit it.`, ''] };
  }
  const diff = compareSnapshots(committed, snapshot);
  result.loosened = diff.loosened;
  result.stale = diff.stale;
  if (diff.loosened.length > 0) {
    return {
      ...result,
      status: 'loosened',
      failed: true,
      err: [
        '',
        `FAIL ${file}: the linter config is looser than the committed snapshot:`,
        '',
        ...listed(diff.loosened),
        '',
        'An override, ignore pattern, plugin or option change, a narrowed root, or a disable comment hides violations the baseline cannot see, so it is not progress.',
        `Fix the code and keep the config as it was. A narrowing that is truly intended is a human decision: review it, run \`${config.updateCommand}\` and commit ${file} with the config change.`,
        '',
      ],
    };
  }
  if (diff.stale.length > 0) {
    if (mode === 'pre-push') {
      return { ...result, status: 'warned', err: [`WARN config snapshot: ${diff.stale.length} stale ${file} ${diff.stale.length === 1 ? 'entry' : 'entries'} in the working tree. Run \`${config.updateCommand}\` before committing, or CI will ask for it.`] };
    }
    return {
      ...result,
      status: 'stale',
      failed: true,
      err: ['', `FAIL ${file} has ${diff.stale.length} stale ${diff.stale.length === 1 ? 'entry' : 'entries'} (the config got stricter but the snapshot was not refreshed). Run \`${config.updateCommand}\` and commit the file.`, ...listed(diff.stale, 20), ''],
    };
  }
  return { ...result, out: [`OK config snapshot: ${file} matches the effective config.`] };
}

/** Prints a gate result: `out` lines to `out`, `err` lines to `err`. */
export function printSnapshotResult(result, { out = console.log, err = console.error } = {}) {
  for (const line of result.out) out(line);
  for (const line of result.err) err(line);
}

/**
 * CLI entry. @param {string[]} argv @param {string} cwd @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv, { tool: TOOL, values: ['mode', 'config'], flags: ['json', 'help'] });
  if (args.flags.help) {
    console.log(HELP);
    return 0;
  }
  const mode = args.values.mode;
  if (!['check', 'pre-push', 'update'].includes(mode)) throw new KitError(`${TOOL}: pass --mode=check, --mode=pre-push or --mode=update`, 2);
  const config = loadConfig(cwd, args.values.config);
  const adapter = await loadAdapter(config);
  const result = await runSnapshotGate({ config, adapter, files: wholeRepoFiles(config, TOOL), mode });
  if (args.flags.json) {
    printSnapshotResult(result, { out: console.error, err: console.error });
    console.log(JSON.stringify({ tool: TOOL, mode, status: result.status, ok: !result.failed, loosened: result.loosened, stale: result.stale }));
  } else {
    printSnapshotResult(result);
    if (result.status === 'skipped') console.log(`${TOOL}: adapter "${config.adapter}" does not describe its config; nothing to compare.`);
  }
  return result.failed ? 1 : 0;
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
