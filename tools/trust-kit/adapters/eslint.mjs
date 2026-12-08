/**
 * eslint.mjs: ESLint through the consumer's own pinned install.
 *
 * Config keys: `eslintConfig` (required, an explicit config file; discovery is never used), `bin` (optional entry
 * script of eslint, relative to the repo root).
 *
 * Contract:
 *   - Runs `node <eslint bin> --config <eslintConfig> --format json --no-warn-ignored --report-unused-disable-directives`
 *     on the files of the run. Exit 0 and 1 mean "ran"; anything else, empty output or non-JSON exits 2.
 *   - A root `.eslintignore`, or any second eslint config file in the repo, exits 2: the run and the snapshot must
 *     describe the same rules. (`ignores` entries inside the explicit config are NOT in the snapshot: protect the
 *     config file with CODEOWNERS or `protectedConfigGlobs`.)
 *   - Rules: the rule id of each message. A fatal or "Parsing error" message is `parse-error`; an "Unused
 *     eslint-disable directive" message is `unused-disable-directive`; each suppression comment is a
 *     `disable-directive` (textual scan). Any other message without a rule id exits 2.
 *   - enabledRules = rules with severity > 0 in `eslint --print-config` of probe files (first file of each
 *     extension, tests apart), unioned, plus the three pseudo-rules. A rule enabled only for a narrow glob that no
 *     probe matches would surface as "not in enabledRules" (exit 2, loud), never as a silent gap.
 *   - describeConfig: `sets.rules` (severity and options per rule, keyed `<rule>@<probe>` when a probe differs),
 *     `sets.plugins`, `values` (languageOptions, linterOptions, settings), `counts.disable-directive`.
 *   - fix({ target, rules }): runs `--fix` with a temporary config that imports the repo config and turns every
 *     rule off except the allowlist, so a fix pass cannot apply other rules' fixes.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { KitError } from '../lib/cli.mjs';
import { DIRECTIVE_PATTERNS } from '../lib/disable-directive.mjs';
import { PARSE_ERROR_RULE, PSEUDO_RULE_IDS, UNUSED_DIRECTIVE_RULE, assertNoStrayConfig, enabledRuleIds, offRulesMap, repoRelative, resolvePackageBin, runChunked, scanDirectives, severityOf, stableProbeFiles } from '../lib/js-linter-common.mjs';
import { parseJsonOutput, runNode } from '../lib/tool-run.mjs';

export const configKeys = [];

const TOOL = 'eslint';
const CONFIG_NAMES = /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.[a-z]+)?)$/;
const UNUSED = /^Unused eslint-(?:disable|enable) directive/;

function prepare(config) {
  const { cwd } = config;
  if (typeof config.eslintConfig !== 'string' || config.eslintConfig === '') {
    throw new KitError(`trust-kit: ${config.configFile}: adapter "eslint" needs "eslintConfig" (an explicit config file; discovery is never used)`, 2);
  }
  if (!existsSync(path.resolve(cwd, config.eslintConfig))) throw new KitError(`trust-kit: eslintConfig "${config.eslintConfig}" does not exist (cwd ${cwd})`, 2);
  assertNoStrayConfig({ cwd, tool: TOOL, explicit: config.eslintConfig, configNames: CONFIG_NAMES, rootFiles: ['.eslintignore'] });
  return { cwd, bin: resolvePackageBin({ cwd, pkg: 'eslint', override: config.bin, tool: TOOL }), configPath: path.resolve(cwd, config.eslintConfig) };
}

/**
 * Parses `eslint --format json` output into adapter diagnostics.
 * @param {string} stdout
 * @param {string} cwd repo root, to make file paths repo-relative
 */
export function parseEslintJson(stdout, cwd) {
  const data = parseJsonOutput(stdout, 'eslint');
  if (!Array.isArray(data)) throw new KitError('trust-kit: eslint JSON output must be an array of file results', 2);
  const diagnostics = [];
  for (const result of data) {
    if (!result || typeof result.filePath !== 'string' || !Array.isArray(result.messages)) throw new KitError(`trust-kit: unexpected eslint result entry: ${JSON.stringify(result).slice(0, 200)}`, 2);
    const file = repoRelative(cwd, result.filePath);
    for (const message of result.messages) {
      let rule = message.ruleId;
      if (rule === null || rule === undefined) {
        if (message.fatal || /^Parsing error/.test(message.message ?? '')) rule = PARSE_ERROR_RULE;
        else if (UNUSED.test(message.message ?? '')) rule = UNUSED_DIRECTIVE_RULE;
        else throw new KitError(`trust-kit: eslint reported a message without a rule id for ${file}: ${String(message.message).slice(0, 200)}`, 2);
      }
      diagnostics.push({ file, rule, message: String(message.message ?? ''), line: message.line, column: message.column });
    }
  }
  return diagnostics;
}

/** The `rules` map of `eslint --print-config` output (an object); anything else exits 2. */
export function rulesOfPrintConfig(printed) {
  if (!printed || typeof printed !== 'object' || typeof printed.rules !== 'object' || printed.rules === null) {
    throw new KitError('trust-kit: eslint --print-config did not return a { rules } object', 2);
  }
  return printed.rules;
}

function printConfig(env, file) {
  const result = runNode(env.bin, ['--config', env.configPath, '--print-config', file], { cwd: env.cwd, label: TOOL });
  if (result.status !== 0) throw new KitError(`trust-kit: eslint --print-config ${file} exited ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`, 2);
  return parseJsonOutput(result.stdout, 'eslint --print-config');
}

export async function analyze({ cwd, files, config }) {
  const env = prepare(config);
  const stdouts = runChunked({
    bin: env.bin,
    args: ['--config', env.configPath, '--format', 'json', '--no-warn-ignored', '--report-unused-disable-directives'],
    files,
    cwd,
    okStatuses: [0, 1],
    tool: TOOL,
  });
  const diagnostics = stdouts.flatMap((stdout) => parseEslintJson(stdout, cwd));
  diagnostics.push(...scanDirectives(cwd, files, DIRECTIVE_PATTERNS.js));
  const enabled = new Set(PSEUDO_RULE_IDS);
  for (const { file } of stableProbeFiles(config, TOOL)) for (const id of enabledRuleIds(rulesOfPrintConfig(printConfig(env, file)))) enabled.add(id);
  return { enabledRules: [...enabled], diagnostics };
}

export async function describeConfig({ cwd, config, files }) {
  const env = prepare(config);
  const rules = {};
  const plugins = {};
  let first = null;
  for (const { key, file } of stableProbeFiles(config, TOOL)) {
    const printed = printConfig(env, file);
    first ??= printed;
    for (const [id, entry] of Object.entries(rulesOfPrintConfig(printed))) {
      if (severityOf(entry) === 0) continue;
      const value = canonicalJson(entry);
      if (!(id in rules)) rules[id] = value;
      else if (rules[id] !== value) rules[`${id}@${key}`] = value;
    }
    for (const plugin of Array.isArray(printed.plugins) ? printed.plugins : Object.keys(printed.plugins ?? {})) plugins[String(plugin)] = true;
  }
  return {
    values: { languageOptions: first.languageOptions ?? null, linterOptions: first.linterOptions ?? null, settings: first.settings ?? null },
    sets: { rules, plugins },
    counts: { 'disable-directive': scanDirectives(cwd, files, DIRECTIVE_PATTERNS.js).length },
  };
}

/**
 * Source of a temporary flat config that keeps the repo config but turns off every rule outside `allow`.
 * @param {string} configPath absolute path of the repo's eslint config
 * @param {Iterable<string>} allRules every rule id the repo config knows
 * @param {string[]} allow rules whose fixes may run
 */
export function buildFixOnlyConfigSource(configPath, allRules, allow) {
  return [
    `import base from ${JSON.stringify(pathToFileURL(configPath).href)};`,
    'const list = Array.isArray(base) ? base : [base];',
    `export default [...list, { rules: ${JSON.stringify(offRulesMap(allRules, allow))} }];`,
    '',
  ].join('\n');
}

export async function fix({ cwd, config, target, rules }) {
  if (!Array.isArray(rules) || rules.length === 0) throw new KitError('trust-kit: eslint fix() needs a non-empty rule allowlist', 2);
  const env = prepare(config);
  const probe = stableProbeFiles(config, TOOL)[0].file;
  const all = Object.keys(rulesOfPrintConfig(printConfig(env, probe)));
  const dir = mkdtempSync(path.join(tmpdir(), 'trust-kit-eslint-fix-'));
  try {
    const temp = path.join(dir, 'eslint.fix.config.mjs');
    writeFileSync(temp, buildFixOnlyConfigSource(env.configPath, all, rules));
    runChunked({ bin: env.bin, args: ['--config', temp, '--fix', '--no-warn-ignored'], files: [target], cwd, okStatuses: [0, 1], tool: `${TOOL} --fix` });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { fixed: true };
}
