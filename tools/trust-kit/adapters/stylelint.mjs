/**
 * stylelint.mjs: stylelint through the consumer's own pinned install.
 *
 * Config keys: `stylelintConfig` (required: an explicit root config file; discovery is never used, it costs seconds
 * per file), `bin` (optional entry script), and the common `extensions` (style file types).
 *
 * Contract:
 *   - Runs `node <stylelint bin> --config <stylelintConfig> --formatter json --report-needless-disables`. Exit 0
 *     (clean) and 2 (lint problems) mean "ran"; 1 (fatal), 64, 78 or anything else exits 2. The JSON report is read
 *     from stdout, or from stderr when stdout is empty (the stream is a CLI detail that has changed between
 *     releases); empty output or non-JSON exits 2.
 *   - A second config source exits 2: a stylelint config file other than the explicit one (nested or root), a
 *     `stylelint` key in any package.json, a root `.stylelintignore`. The run and the snapshot use the SAME file.
 *   - Rules: the stylelint rule name. `CssSyntaxError` and parse errors are `parse-error`; a needless disable is
 *     `unused-disable-directive`; each `stylelint-disable*` comment is a `disable-directive` (textual scan).
 *     Invalid option warnings in the report mean a broken config and exit 2.
 *   - enabledRules = rules on in `stylelint --print-config` of probe files (first file of each extension, unioned),
 *     plus the pseudo-rules.
 *   - describeConfig groups the effective config per file extension: the largest group is the base (`sets.rules`),
 *     an extension whose resolved config differs is an exemption entry (`sets.exemptions`); `values` hold
 *     ignoreFiles, customSyntax, defaultSeverity, allowEmptyInput, ignoreDisables and the plugin list;
 *     `counts.disable-directive`. Consider `ignoreDisables: true` in the tool config so inline disables cannot
 *     hide hits from the tool itself.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson, hashOf } from '../lib/canonical-json.mjs';
import { KitError } from '../lib/cli.mjs';
import { DIRECTIVE_PATTERNS } from '../lib/disable-directive.mjs';
import { listRepoFiles } from '../lib/git.mjs';
import { PARSE_ERROR_RULE, PSEUDO_RULE_IDS, UNUSED_DIRECTIVE_RULE, assertNoStrayConfig, repoRelative, resolvePackageBin, scanDirectives, stableProbeFiles } from '../lib/js-linter-common.mjs';
import { lintedFiles } from '../lib/linted-files.mjs';
import { chunkArgs, parseJsonOutput, runNode } from '../lib/tool-run.mjs';

export const configKeys = [];

const TOOL = 'stylelint';
const CONFIG_NAMES = /^(?:\.stylelintrc(?:\.[a-z]+)?|stylelint\.config\.[cm]?[jt]s)$/;
const VALUE_KEYS = ['ignoreFiles', 'customSyntax', 'defaultSeverity', 'allowEmptyInput', 'ignoreDisables'];

function prepare(config) {
  const { cwd } = config;
  if (typeof config.stylelintConfig !== 'string' || config.stylelintConfig === '') {
    throw new KitError(`trust-kit: ${config.configFile}: adapter "stylelint" needs "stylelintConfig" (an explicit root config file; discovery is never used)`, 2);
  }
  if (!existsSync(path.resolve(cwd, config.stylelintConfig))) throw new KitError(`trust-kit: stylelintConfig "${config.stylelintConfig}" does not exist (cwd ${cwd})`, 2);
  assertNoStrayConfig({ cwd, tool: TOOL, explicit: config.stylelintConfig, configNames: CONFIG_NAMES, rootFiles: ['.stylelintignore'] });
  for (const file of listRepoFiles(cwd)) {
    if (path.posix.basename(file) !== 'package.json' || file.split('/').includes('node_modules') || !existsSync(path.join(cwd, file))) continue;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(path.join(cwd, file), 'utf8'));
    } catch {
      continue;
    }
    if (manifest && typeof manifest === 'object' && 'stylelint' in manifest) {
      throw new KitError(`trust-kit: ${TOOL}: ${file} has a "stylelint" key, a second config source that would swap the rules. Move it into ${config.stylelintConfig} and delete the key.`, 2);
    }
  }
  return { cwd, bin: resolvePackageBin({ cwd, pkg: 'stylelint', override: config.bin, tool: TOOL }), configPath: path.resolve(cwd, config.stylelintConfig) };
}

/**
 * Parses `stylelint --formatter json` output into adapter diagnostics.
 * @param {string} text report text
 * @param {string} cwd
 */
export function parseStylelintJson(text, cwd) {
  const data = parseJsonOutput(text, TOOL);
  if (!Array.isArray(data)) throw new KitError('trust-kit: stylelint JSON output must be an array of file results', 2);
  const diagnostics = [];
  for (const result of data) {
    if (typeof result?.source !== 'string' || result.source === '') throw new KitError(`trust-kit: unexpected stylelint result entry: ${JSON.stringify(result).slice(0, 200)}`, 2);
    if ((result.invalidOptionWarnings ?? []).length > 0) {
      throw new KitError(`trust-kit: stylelint reported invalid options in the config: ${JSON.stringify(result.invalidOptionWarnings).slice(0, 400)}`, 2);
    }
    const file = repoRelative(cwd, result.source);
    for (const warning of result.warnings ?? []) {
      let rule = warning.rule;
      if (rule === 'CssSyntaxError') rule = PARSE_ERROR_RULE;
      else if (rule === '--report-needless-disables') rule = UNUSED_DIRECTIVE_RULE;
      else if (typeof rule !== 'string' || rule === '') throw new KitError(`trust-kit: stylelint reported a warning without a rule for ${file}: ${String(warning.text).slice(0, 200)}`, 2);
      diagnostics.push({ file, rule, message: String(warning.text ?? ''), line: warning.line, column: warning.column });
    }
  }
  return diagnostics;
}

/** Whether a resolved-config rule entry is on: `[primary, secondary]` or a bare primary that is not null or false. */
export const isStylelintRuleOn = (entry) => {
  const primary = Array.isArray(entry) ? entry[0] : entry;
  return primary !== null && primary !== undefined && primary !== false;
};

/** Names of the rules that are on in a resolved config. */
export function enabledStylelintRules(resolved) {
  if (!resolved || typeof resolved !== 'object' || typeof resolved.rules !== 'object' || resolved.rules === null) {
    throw new KitError('trust-kit: stylelint --print-config did not return a { rules } object', 2);
  }
  return Object.entries(resolved.rules).filter(([, entry]) => isStylelintRuleOn(entry)).map(([name]) => name);
}

function printConfig(env, file) {
  const result = runNode(env.bin, [file, '--config', env.configPath, '--print-config'], { cwd: env.cwd, label: TOOL });
  if (result.status !== 0) throw new KitError(`trust-kit: stylelint --print-config ${file} exited ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`, 2);
  return parseJsonOutput(result.stdout, 'stylelint --print-config');
}

export async function analyze({ cwd, files, config }) {
  const env = prepare(config);
  const args = ['--config', env.configPath, '--formatter', 'json', '--report-needless-disables'];
  const diagnostics = [];
  for (const group of chunkArgs(files, { fixedChars: args.join(' ').length + env.bin.length })) {
    const result = runNode(env.bin, [...args, ...group], { cwd, label: TOOL });
    if (result.status !== 0 && result.status !== 2) {
      throw new KitError(`trust-kit: stylelint exited with code ${result.status} (expected 0 or 2; 1 is a fatal error, 78 an invalid config). ${(result.stderr || result.stdout).trim().slice(0, 600)}`, 2);
    }
    diagnostics.push(...parseStylelintJson(result.stdout.trim() !== '' ? result.stdout : result.stderr, cwd));
  }
  diagnostics.push(...scanDirectives(cwd, files, DIRECTIVE_PATTERNS.stylelint));
  const enabled = new Set(PSEUDO_RULE_IDS);
  for (const { file } of stableProbeFiles(config, TOOL)) for (const rule of enabledStylelintRules(printConfig(env, file))) enabled.add(rule);
  return { enabledRules: [...enabled], diagnostics };
}

export async function describeConfig({ cwd, config, files }) {
  const env = prepare(config);
  const countByExtension = new Map();
  for (const file of lintedFiles(config, TOOL)) countByExtension.set(path.posix.extname(file), (countByExtension.get(path.posix.extname(file)) ?? 0) + 1);
  const byExtension = new Map();
  for (const { file } of stableProbeFiles(config, TOOL)) {
    const extension = path.posix.extname(file);
    if (!byExtension.has(extension)) byExtension.set(extension, printConfig(env, file));
  }
  const [baseExtension] = [...byExtension.keys()].sort((a, b) => (countByExtension.get(b) ?? 0) - (countByExtension.get(a) ?? 0) || (a < b ? -1 : 1));
  const base = byExtension.get(baseExtension);
  const rules = {};
  for (const [name, entry] of Object.entries(base.rules ?? {})) if (isStylelintRuleOn(entry)) rules[name] = canonicalJson(entry);
  const exemptions = {};
  for (const [extension, resolved] of byExtension) {
    if (extension !== baseExtension && hashOf(resolved) !== hashOf(base)) exemptions[extension || '(none)'] = hashOf(resolved);
  }
  const values = Object.fromEntries(VALUE_KEYS.map((key) => [key, base[key] ?? null]));
  values.plugins = Array.isArray(base.plugins) ? base.plugins.map((plugin) => (typeof plugin === 'string' ? plugin : canonicalJson(plugin))) : null;
  return { values, sets: { rules, exemptions }, counts: { 'disable-directive': scanDirectives(cwd, files, DIRECTIVE_PATTERNS.stylelint).length } };
}
