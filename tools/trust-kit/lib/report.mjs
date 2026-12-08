/**
 * report.mjs: failure and status text written for the AI reader. Pure functions returning arrays of lines.
 *
 * Contract: every failure says what to do instead (agents copy the fix literally). Hint commands come from the
 * kit config (`fixCommand`, `updateCommand`, `baselineFile`), never from a hardcoded package manager. Output is
 * ASCII only (FAIL, WARN, OK) so Windows consoles and CI logs render it the same way.
 * The agent instruction closes every regression report: fix the root cause, no disable comments, no baseline edit.
 */
import { plural } from './compare.mjs';

const MAX_LISTED = 20;

/** The closing instruction of a failure report. */
export function agentInstruction({ baselineFile, fixCommand }) {
  return [
    fixCommand
      ? `Fix the root cause each error names (\`${fixCommand}\` applies the safe auto-fixes).`
      : 'Fix the root cause each error names.',
    `Do not add disable comments or edit ${baselineFile}: the baseline only shrinks.`,
    'Code moved to a new file is new code to the gate: fix its violations as you move it.',
  ];
}

/**
 * Regression report: every diagnostic of each offending file/rule pair (counts have no identity).
 * @param {{file: string, rule: string, count: number, limit: number, diagnostics: object[]}[]} regressions
 * @param {object} config kit config
 * @param {string[]} [unenforced] rules the baseline does not enforce yet (adds the "just enabled it" hint)
 */
export function formatRegressions(regressions, config, unenforced = []) {
  const lines = ['', `FAIL ${regressions.length} file/rule ${plural(regressions.length, 'pair has', 'pairs have')} violations that are not in the baseline (${config.baselineFile}):`, ''];
  for (const { file, rule, count, limit, diagnostics } of regressions) {
    lines.push(`  ${file}  ${rule}  (found ${count}, baseline allows ${limit})`);
    for (const diagnostic of diagnostics) {
      const where = diagnostic.line ? `${diagnostic.line}:${diagnostic.column ?? 0}` : '-';
      lines.push(`    ${where}  ${diagnostic.message}`);
      if (diagnostic.help) lines.push(`        ${diagnostic.help}`);
    }
  }
  const fresh = [...new Set(regressions.map((item) => item.rule))].filter((rule) => unenforced.includes(rule));
  if (fresh.length > 0) {
    lines.push('', `Rule(s) ${fresh.join(', ')} are not enforced in ${config.baselineFile} yet. If you just turned them on deliberately, run \`${config.updateCommand}\` to freeze their existing violations and commit the file together with the lint config change.`);
  }
  lines.push('', ...agentInstruction(config), '');
  return lines;
}

/** Entries whose violations went away without the baseline being shrunk. */
export function formatStale(improvements, config) {
  const lines = ['', `FAIL ${improvements.length} baseline ${plural(improvements.length, 'entry no longer occurs', 'entries no longer occur')} (code got better but ${config.baselineFile} was not shrunk).`, `Run \`${config.updateCommand}\` and commit ${config.baselineFile}. Leftover headroom would let new violations of those rules back in.`, ''];
  for (const { file, rule, count, limit } of improvements.slice(0, MAX_LISTED)) lines.push(`  ${file}  ${rule}  (baseline ${limit}, now ${count})`);
  if (improvements.length > MAX_LISTED) lines.push(`  ... and ${improvements.length - MAX_LISTED} more`);
  lines.push('');
  return lines;
}

/** Warning variant of `formatStale` (pre-push: the working tree may hold other agents' uncommitted fixes). */
export const formatStaleWarning = (improvements, config) => [
  `WARN ${improvements.length} baseline ${plural(improvements.length, 'entry no longer occurs', 'entries no longer occur')} in the working tree. Run \`${config.updateCommand}\` before committing them, or CI will ask for it.`,
];

/** Refusal printed by pre-commit for files that are staged and also carry unstaged edits. */
export const formatPartialStaging = (files) => [
  '',
  'FAIL these staged files also have unstaged changes, so the hook cannot check exactly what is being committed.',
  'Stage the whole file (`git add <file>`) or stash the rest of it (`git stash push -- <file>`), then commit again:',
  '',
  ...files.map((file) => `  ${file}`),
  '',
];

/** Rules the baseline enforces that the adapter no longer reports (a rule was switched off). */
export const formatRemovedRules = (rules, config) => [
  '',
  `FAIL ${rules.length} ${plural(rules.length, 'rule is', 'rules are')} enforced in ${config.baselineFile} but the linter no longer reports ${plural(rules.length, 'it', 'them')}: ${rules.join(', ')}.`,
  'A rule cannot be switched off to make violations disappear. Restore the rule in the lint config (or restore the removed plugin or preset).',
  'Retiring a rule for good is an owner decision made outside this tool.',
  '',
];

/** Rules the adapter reports that the baseline does not list yet, without any violation (stale enabledRules). */
export const formatNewRules = (rules, config) => [
  '',
  `FAIL ${rules.length} newly enabled ${plural(rules.length, 'rule is', 'rules are')} not recorded in ${config.baselineFile}: ${rules.join(', ')}.`,
  `Run \`${config.updateCommand}\` and commit ${config.baselineFile} together with the lint config change.`,
  '',
];

/** `debt: 12 violations across 3 rules (delta vs baseline: -2)`. */
export function debtLine({ total, rules, delta, label = '' }) {
  const sign = delta > 0 ? `+${delta}` : String(delta);
  return `debt: ${total} ${plural(total, 'violation', 'violations')} across ${rules} ${plural(rules, 'rule', 'rules')} (delta vs baseline${label}: ${sign})`;
}
