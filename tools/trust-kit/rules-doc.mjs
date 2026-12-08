#!/usr/bin/env node
/**
 * rules-doc.mjs: generates and verifies `docs/trust-rules.md`, the table of every rule the gate enforces
 * (what it flags, why it exists, ticket, pyramid level, frozen violations), from the rule catalogs.
 *
 *   --write   create or refresh the file (exit 1, nothing written, when an enabled rule has no catalog entry)
 *   --check   exit 1 when the file is missing or differs from a fresh render, or when an enabled rule has no
 *             catalog entry (the ids are listed with where to add them)
 *
 * The ratchet runs the same logic itself: `update` regenerates the doc after writing the baseline, `check`,
 * `pre-push` and `pre-commit` verify it, so CI fails on a stale doc without a separate step. See lib/rules-doc.mjs
 * for the inputs and lib/rule-catalog.mjs for the entry format.
 *
 * Usage: node rules-doc.mjs --write | --check
 * Exit: 0 current or written, 1 stale, missing or incomplete, 2 bad catalog, config or baseline.
 */
import process from 'node:process';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';
import { RULES_DOC_FILE, describeRulesDocProblem, evaluateRulesDoc } from './lib/rules-doc.mjs';

const TOOL = 'trust-rules-doc';

const HELP = `Usage: node rules-doc.mjs --write | --check

  --write   create or refresh ${RULES_DOC_FILE} from the baselines and the rule catalogs
  --check   fail when ${RULES_DOC_FILE} is missing or stale, or an enabled rule has no catalog entry
Exit: 0 current or written, 1 stale, missing or incomplete, 2 bad catalog, config or baseline.`;

/**
 * CLI entry. @param {string[]} argv @param {string} cwd @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { flags } = parseArgs(argv, { tool: TOOL, flags: ['write', 'check', 'help'] });
  if (flags.help) {
    console.log(HELP);
    return 0;
  }
  if (flags.write === flags.check) throw new KitError(`${TOOL}: pass exactly one of --write or --check (try --help)`, 2);
  const result = await evaluateRulesDoc(cwd, { write: flags.write });
  const problem = describeRulesDocProblem(result, cwd);
  if (problem.length > 0) {
    for (const line of problem) console.error(line);
    return 1;
  }
  console.log(result.status === 'written' ? `OK ${TOOL}: wrote ${RULES_DOC_FILE}.` : `OK ${TOOL}: ${RULES_DOC_FILE} is current.`);
  return 0;
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
