/**
 * baseline.mjs: read, validate, write and mutate the ratchet baseline.
 *
 * File format (version 1, sorted keys, LF, trailing newline, one file entry per line so merges stay small):
 *   { "version": 1,
 *     "enabledRules": ["ns/rule"],                       COMPLETE sorted list of enforced rules
 *     "violations": { "<file>": { "<rule>": <count> } }, counts are integers > 0; a file with no rules is absent
 *     "frozenScopes": ["test/"] }                        only widened scopes; omitted when empty
 *
 * Contract:
 *   - `readBaseline` returns an empty baseline for a missing file ONLY when `{ missingOk: true }`; callers
 *     that gate on it (check, pre-commit) treat a missing file as a setup error.
 *   - A file that exists but is invalid (bad JSON, wrong shape, unknown version) exits 2.
 *   - `shrink` lowers entries (deleting a rule at 0 and a file with no rules); it can never raise a count.
 *   - `freezeNew` is the only function that adds entries; callers decide which pairs may be frozen.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { KitError } from './cli.mjs';

export const BASELINE_VERSION = 1;

/** A fresh, empty baseline object. */
export const emptyBaseline = () => ({ version: BASELINE_VERSION, enabledRules: [], violations: {}, frozenScopes: [] });

const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

/**
 * Parses and validates baseline text. Exits 2 (KitError) when it is not a valid baseline.
 * @param {string} text file content
 * @param {string} [label] file name used in messages
 */
export function parseBaseline(text, label = 'baseline') {
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (error) {
    throw new KitError(`${label} is not valid JSON: ${error.message}`, 2);
  }
  const bad = (reason) => new KitError(`${label} is not a valid baseline: ${reason}`, 2);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('the top level must be an object');
  if (data.version !== undefined && data.version !== BASELINE_VERSION) throw bad(`unsupported version ${JSON.stringify(data.version)}`);
  if (!isStringArray(data.enabledRules)) throw bad('"enabledRules" must be an array of strings');
  if (!data.violations || typeof data.violations !== 'object' || Array.isArray(data.violations)) throw bad('"violations" must be an object');
  if (data.frozenScopes !== undefined && !isStringArray(data.frozenScopes)) throw bad('"frozenScopes" must be an array of strings');
  const violations = {};
  for (const [file, rules] of Object.entries(data.violations)) {
    if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw bad(`violations["${file}"] must be an object`);
    for (const [rule, count] of Object.entries(rules)) {
      if (!Number.isInteger(count) || count < 1) throw bad(`violations["${file}"]["${rule}"] must be an integer above 0`);
    }
    violations[file] = { ...rules };
  }
  return { version: BASELINE_VERSION, enabledRules: [...data.enabledRules], violations, frozenScopes: [...(data.frozenScopes ?? [])] };
}

/**
 * Reads the baseline file.
 * @param {string} file path
 * @param {{missingOk?: boolean}} [options] return an empty baseline instead of exiting 2 when the file is absent
 */
export function readBaseline(file, { missingOk = false } = {}) {
  if (!existsSync(file)) {
    if (missingOk) return emptyBaseline();
    throw new KitError(`${file} does not exist. Create it with the update mode of the ratchet and commit it.`, 2);
  }
  return parseBaseline(readFileSync(file, 'utf8'), file);
}

const quote = JSON.stringify;

/** Serializes a baseline deterministically (see the file format above). */
export function serializeBaseline({ enabledRules, violations, frozenScopes = [] }) {
  const lines = ['{', `  "version": ${BASELINE_VERSION},`];
  const rules = [...new Set(enabledRules)].sort();
  lines.push(rules.length === 0 ? '  "enabledRules": [],' : `  "enabledRules": [\n${rules.map((rule) => `    ${quote(rule)}`).join(',\n')}\n  ],`);
  const files = Object.keys(violations)
    .sort()
    .filter((file) => Object.keys(violations[file]).length > 0);
  const entries = files.map((file) => {
    const inner = Object.keys(violations[file])
      .sort()
      .map((rule) => `${quote(rule)}: ${violations[file][rule]}`)
      .join(', ');
    return `    ${quote(file)}: { ${inner} }`;
  });
  const scopes = [...new Set(frozenScopes)].sort();
  const violationsText = entries.length === 0 ? '  "violations": {}' : `  "violations": {\n${entries.join(',\n')}\n  }`;
  lines.push(scopes.length === 0 ? violationsText : `${violationsText},`);
  if (scopes.length > 0) lines.push(`  "frozenScopes": [\n${scopes.map((scope) => `    ${quote(scope)}`).join(',\n')}\n  ]`);
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/** Writes the baseline only when the bytes change. @returns {boolean} whether the file was written */
export function writeBaseline(file, baseline) {
  const text = serializeBaseline(baseline);
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return false;
  writeFileSync(file, text);
  return true;
}

/**
 * Lowers entries to their new counts. `improvements` come from `compare()`.
 * @param {Record<string, Record<string, number>>} violations mutated in place
 * @param {{file: string, rule: string, count: number}[]} improvements
 */
export function shrink(violations, improvements) {
  for (const { file, rule, count } of improvements) {
    if (!violations[file] || violations[file][rule] === undefined) continue;
    if (count >= violations[file][rule]) continue;
    if (count === 0) delete violations[file][rule];
    else violations[file][rule] = count;
    if (Object.keys(violations[file]).length === 0) delete violations[file];
  }
}

/**
 * Adds entries for pairs the baseline does not track yet (a newly enforced rule, or a widened scope).
 * Never overwrites an existing pair, so it can never raise a tracked count.
 * @param {Record<string, Record<string, number>>} violations mutated in place
 * @param {{file: string, rule: string, count: number}[]} entries
 * @returns {number} total violations frozen
 */
export function freezeNew(violations, entries) {
  let frozen = 0;
  for (const { file, rule, count } of entries) {
    if (violations[file]?.[rule] !== undefined || count < 1) continue;
    (violations[file] ??= {})[rule] = count;
    frozen += count;
  }
  return frozen;
}

/** Sum of every frozen count. */
export const totalViolations = (violations) =>
  Object.values(violations).reduce((sum, rules) => sum + Object.values(rules).reduce((inner, count) => inner + count, 0), 0);

/** Number of distinct rules that still have at least one frozen violation. */
export const rulesWithDebt = (violations) => new Set(Object.values(violations).flatMap((rules) => Object.keys(rules))).size;
