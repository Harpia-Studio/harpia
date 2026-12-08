/**
 * depcruise.mjs: dependency-cruiser, for import-graph and architecture rules a per-file linter cannot see
 * (a controller importing the ORM, one module importing another's internals, production code importing a spec).
 *
 * Config keys: `depcruiseConfig` (required: a .json, .cjs, .js or .mjs dependency-cruiser config), `bin` (optional
 * entry script), and the common `roots` (the folders to cruise).
 *
 * Contract:
 *   - Rule id = the `name` of a `forbidden` rule. A rule without a name, or two with the same name, exits 2. Rules
 *     with severity "ignore" are not enabled. When the config has an `allowed` list, the rule `not-in-allowed` is
 *     enabled too. The diagnostic sits on the IMPORTING file; the rule `comment` becomes `help`, so write each
 *     comment as an instruction to the agent ("import X through the barrel instead").
 *   - `--ignore-known` is never passed: the baseline is the only allowance.
 *   - Whole mode cruises the roots with the warm cache. Partial mode (a pre-commit subset) cruises the given files
 *     with `--max-depth 1 --no-cache`: exact for path rules, INEXACT for cycle and orphan rules, so run this adapter
 *     in pre-push and CI, not in pre-commit. Above 200 files the adapter cruises the roots and filters (Windows
 *     command-line limit).
 *   - dependency-cruiser exits with its error count, so any exit status is accepted as long as stdout is a valid
 *     report with a `summary`; a crash prints no report and exits 2 here.
 *   - describeConfig: `sets.rules` (severity, scope, from and to of every forbidden rule), `values` (allowed list,
 *     `allowedSeverity`, and the options that narrow the graph: exclude, doNotFollow, includeOnly, focus).
 *     Path narrowing inside a rule or an option is therefore LOOSENED in the config snapshot.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { KitError } from '../lib/cli.mjs';
import { normalizePath } from '../lib/git.mjs';
import { repoRelative, resolvePackageBin, runChunked } from '../lib/js-linter-common.mjs';
import { parseJsonOutput } from '../lib/tool-run.mjs';

export const configKeys = [];

export const NOT_IN_ALLOWED = 'not-in-allowed';
const TOOL = 'dependency-cruiser';
const MAX_FILE_ARGS = 200;
const NARROWING_OPTIONS = ['exclude', 'doNotFollow', 'includeOnly', 'focus', 'moduleSystems', 'tsPreCompilationDeps'];
const bad = (message) => new KitError(`trust-kit: adapter "depcruise": ${message}`, 2);

/** Loads a dependency-cruiser config file (JSON, or a JS module with a default or `module.exports` object). */
export async function loadCruiseConfig(cwd, file) {
  const full = path.resolve(cwd, file);
  if (!existsSync(full)) throw bad(`depcruiseConfig "${file}" does not exist (cwd ${cwd})`);
  try {
    if (/\.json$/i.test(file)) return JSON.parse(readFileSync(full, 'utf8').replace(/^﻿/, ''));
    const loaded = await import(pathToFileURL(full).href);
    return loaded.default ?? loaded;
  } catch (error) {
    if (error instanceof KitError) throw error;
    throw bad(`cannot load depcruiseConfig "${file}": ${error.message}`);
  }
}

/**
 * Validates the forbidden rules of a loaded config.
 * @returns {{rules: {name: string, severity: string, comment: string|null, definition: object}[], hasAllowed: boolean}}
 */
export function readRules(cruiseConfig) {
  const forbidden = cruiseConfig?.forbidden ?? [];
  if (!Array.isArray(forbidden)) throw bad('"forbidden" in the dependency-cruiser config must be an array');
  const names = new Set();
  const rules = [];
  for (const rule of forbidden) {
    if (typeof rule?.name !== 'string' || rule.name === '') throw bad(`a forbidden rule has no name: ${JSON.stringify(rule).slice(0, 160)}. Name every rule: the name is the rule id in the baseline.`);
    if (names.has(rule.name)) throw bad(`two forbidden rules are named "${rule.name}"; names are rule ids and must be unique`);
    names.add(rule.name);
    const severity = rule.severity ?? 'warn';
    if (severity === 'ignore') continue;
    rules.push({ name: rule.name, severity, comment: typeof rule.comment === 'string' ? rule.comment : null, definition: { severity, scope: rule.scope ?? null, from: rule.from ?? null, to: rule.to ?? null } });
  }
  const hasAllowed = Array.isArray(cruiseConfig?.allowed) && cruiseConfig.allowed.length > 0;
  return { rules, hasAllowed };
}

/**
 * Violations of a `--output-type json` report as adapter diagnostics.
 * @param {string} stdout
 * @param {string} cwd
 * @param {Map<string, string|null>} comments rule name to its `comment`
 */
export function parseCruiseJson(stdout, cwd, comments = new Map()) {
  const data = parseJsonOutput(stdout, TOOL);
  const violations = data?.summary?.violations;
  if (!Array.isArray(violations)) throw new KitError('trust-kit: dependency-cruiser output has no summary.violations array (not a --output-type json report)', 2);
  const diagnostics = [];
  for (const violation of violations) {
    if (violation.rule?.severity === 'ignore') continue;
    const name = violation.rule?.name;
    if (typeof name !== 'string' || name === '') throw new KitError(`trust-kit: dependency-cruiser reported a violation without a rule name: ${JSON.stringify(violation).slice(0, 200)}`, 2);
    if (typeof violation.from !== 'string' || violation.from === '') throw new KitError(`trust-kit: diagnostic without a file: dependency-cruiser violation of ${name}`, 2);
    const via = Array.isArray(violation.cycle) ? ` (cycle: ${violation.cycle.map((step) => step.name ?? step).join(' -> ')})` : '';
    diagnostics.push({
      file: repoRelative(cwd, violation.from),
      rule: name,
      message: `${violation.from} -> ${violation.to ?? violation.from}${via}`,
      help: comments.get(name) ?? undefined,
    });
  }
  return diagnostics;
}

async function prepare(config) {
  const { cwd } = config;
  if (typeof config.depcruiseConfig !== 'string' || config.depcruiseConfig === '') throw bad('needs "depcruiseConfig"');
  const cruiseConfig = await loadCruiseConfig(cwd, config.depcruiseConfig);
  const { rules, hasAllowed } = readRules(cruiseConfig);
  const bin = resolvePackageBin({ cwd, pkg: 'dependency-cruiser', override: config.bin, tool: TOOL });
  return { cwd, cruiseConfig, rules, hasAllowed, bin };
}

export async function analyze({ cwd, files, whole, config }) {
  const env = await prepare(config);
  const comments = new Map(env.rules.map((rule) => [rule.name, rule.comment]));
  const base = ['--config', config.depcruiseConfig, '--output-type', 'json'];
  const exact = whole || files.length > MAX_FILE_ARGS;
  const args = exact ? [...base, '--cache'] : [...base, '--max-depth', '1', '--no-cache'];
  const targets = exact ? config.roots : files;
  const stdouts = runChunked({ bin: env.bin, args, files: targets, cwd, okStatuses: (status) => status >= 0, tool: TOOL });
  const inRun = new Set(files.map(normalizePath));
  const diagnostics = stdouts.flatMap((stdout) => parseCruiseJson(stdout, cwd, comments)).filter((diagnostic) => inRun.has(diagnostic.file));
  const enabledRules = env.rules.map((rule) => rule.name);
  if (env.hasAllowed) enabledRules.push(NOT_IN_ALLOWED);
  return { enabledRules, diagnostics };
}

export async function describeConfig({ config }) {
  const env = await prepare(config);
  const options = {};
  for (const key of NARROWING_OPTIONS) options[key] = env.cruiseConfig.options?.[key] ?? null;
  return {
    values: { allowed: env.cruiseConfig.allowed ?? null, allowedSeverity: env.cruiseConfig.allowedSeverity ?? null, options },
    sets: { rules: Object.fromEntries(env.rules.map((rule) => [rule.name, canonicalJson(rule.definition)])) },
    counts: {},
  };
}
