/**
 * compare.mjs: the pure ratchet comparison. No I/O.
 *
 * Contract: `compare(baseline, found, files?)`
 *   baseline  the `violations` map `{file: {rule: count}}` (a whole baseline object is accepted too)
 *   found     `{file: {rule: Diagnostic[] | number}}` (see `groupByFileAndRule`)
 *   files     optional iterable limiting the files compared (pre-commit: the staged linted files);
 *             default is the union of found and baseline files
 * For every (file, rule) in found UNION baseline: count = found, limit = baseline ?? 0.
 *   count > limit  regression (carries every diagnostic of that pair, not only the extra one: counts have no identity)
 *   count < limit  improvement
 * Results are sorted by file then rule so output is deterministic.
 */
import { KitError } from './cli.mjs';

/**
 * Groups adapter diagnostics into `{file: {rule: Diagnostic[]}}`. A diagnostic without a file exits 2.
 * @param {{file?: string, rule: string}[]} diagnostics
 * @param {(diagnostic: object) => never} [onMissingFile] called for a fileless diagnostic; must throw
 */
export function groupByFileAndRule(diagnostics, onMissingFile) {
  const groups = {};
  for (const diagnostic of diagnostics) {
    if (!diagnostic.file) {
      if (onMissingFile) onMissingFile(diagnostic);
      throw new KitError(`diagnostic without a file: ${JSON.stringify(diagnostic).slice(0, 300)}`, 2);
    }
    ((groups[diagnostic.file] ??= {})[diagnostic.rule] ??= []).push(diagnostic);
  }
  return groups;
}

const countOf = (entry) => (Array.isArray(entry) ? entry.length : (entry ?? 0));

/**
 * @param {object} baseline violations map, or a baseline object with `violations` and `enabledRules`
 * @param {Record<string, Record<string, object[]|number>>} found
 * @param {Iterable<string>} [files]
 * @returns {{regressions: {file: string, rule: string, count: number, limit: number, diagnostics: object[]}[],
 *            improvements: {file: string, rule: string, count: number, limit: number}[]}}
 */
export function compare(baseline, found, files) {
  const violations = Array.isArray(baseline?.enabledRules) && baseline.violations ? baseline.violations : baseline;
  const scope = files ? [...new Set(files)] : [...new Set([...Object.keys(found), ...Object.keys(violations)])];
  const regressions = [];
  const improvements = [];
  for (const file of scope.sort()) {
    const here = found[file] ?? {};
    const allowed = violations[file] ?? {};
    for (const rule of [...new Set([...Object.keys(here), ...Object.keys(allowed)])].sort()) {
      const count = countOf(here[rule]);
      const limit = allowed[rule] ?? 0;
      if (count > limit) regressions.push({ file, rule, count, limit, diagnostics: Array.isArray(here[rule]) ? here[rule] : [] });
      else if (count < limit) improvements.push({ file, rule, count, limit });
    }
  }
  return { regressions, improvements };
}

/** Net change in total violations over a comparison: regressions add, improvements subtract. */
export const netDelta = ({ regressions, improvements }) =>
  regressions.reduce((sum, item) => sum + (item.count - item.limit), 0) - improvements.reduce((sum, item) => sum + (item.limit - item.count), 0);

/** `plural(2, 'entry', 'entries')` -> 'entries'. */
export const plural = (n, one, many) => (n === 1 ? one : many);
