/**
 * sarif.mjs: the universal adapter for any tool that prints machine-readable findings.
 *
 * Config keys:
 *   command            argument array that runs the tool and prints the report on stdout. An element that is exactly
 *                      "{files}" expands to the files of the run (chunked); without it the tool runs once and its
 *                      findings are filtered to the files of the run.
 *   format             "sarif" | "eslint-json" | "ruff-json" | "golangci-json"
 *   rulesManifest      committed JSON array of the rule ids the tool enforces
 *   cwdPerModuleDir    marker file name (for example "main.tf" or "go.mod"): run once per directory that holds it
 *   suppressionPatterns  regex strings that count as `disable-directive` (for example "#\\s*noqa\\b")
 *
 * Contract:
 *   - The manifest IS enabledRules (plus `parse-error` and `disable-directive`). Many tools cannot list their rules,
 *     and an incomplete list would let `update` freeze the first violation of a rule it never saw. A finding whose
 *     rule is not in the manifest exits 2 ("stale manifest or tool upgrade"); a missing or invalid manifest exits 2.
 *     Removing a rule from the manifest is a rule removal, which guard-baseline rejects.
 *   - The tool runs through `runTool` (no shell). Exit 0 and 1 mean "ran"; anything else, empty output or output in
 *     the wrong shape exits 2, as does a SARIF invocation that reports `executionSuccessful: false`.
 *   - A finding without a file exits 2. A finding with no rule id exits 2. A code-less ruff finding (a syntax
 *     error) is `parse-error`.
 *   - Paths are resolved against the directory the tool ran in and must stay inside the repo.
 *   - describeConfig: `values` (command, format, cwdPerModuleDir, suppressionPatterns), `sets.rules` (the manifest),
 *     `counts.disable-directive`.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KitError } from '../lib/cli.mjs';
import { DISABLE_RULE, directiveDiagnostics } from '../lib/disable-directive.mjs';
import { listRepoFiles, normalizePath } from '../lib/git.mjs';
import { PARSE_ERROR_RULE, repoRelative } from '../lib/js-linter-common.mjs';
import { chunkArgs, parseJsonOutput, runTool } from '../lib/tool-run.mjs';
import { parseEslintJson } from './eslint.mjs';

export const configKeys = [];

export const FORMATS = ['sarif', 'eslint-json', 'ruff-json', 'golangci-json'];
const bad = (message) => new KitError(`trust-kit: adapter "sarif": ${message}`, 2);

function uriToPath(uri, runDir) {
  if (typeof uri !== 'string' || uri === '') throw bad('a SARIF result has a location without a uri');
  if (uri.startsWith('file:')) return fileURLToPath(uri);
  const decoded = decodeURIComponent(uri);
  return path.isAbsolute(decoded) ? decoded : path.resolve(runDir, decoded);
}

/** SARIF 2.1.0 results to diagnostics. @param {object} data parsed report @param {string} cwd @param {string} runDir */
export function parseSarif(data, cwd, runDir) {
  if (!data || !Array.isArray(data.runs)) throw bad('the SARIF report has no "runs" array');
  const diagnostics = [];
  for (const run of data.runs) {
    for (const invocation of run.invocations ?? []) {
      if (invocation.executionSuccessful === false) throw bad(`the tool reported executionSuccessful: false (${JSON.stringify(invocation.toolExecutionNotifications ?? []).slice(0, 300)})`);
    }
    for (const result of run.results ?? []) {
      const rule = result.ruleId ?? result.rule?.id;
      if (typeof rule !== 'string' || rule === '') throw bad(`a SARIF result has no ruleId: ${JSON.stringify(result).slice(0, 200)}`);
      const physical = result.locations?.[0]?.physicalLocation;
      if (!physical?.artifactLocation?.uri) throw new KitError(`trust-kit: diagnostic without a file: SARIF result for rule ${rule}`, 2);
      const region = physical.region ?? {};
      diagnostics.push({
        file: repoRelative(cwd, uriToPath(physical.artifactLocation.uri, runDir)),
        rule,
        message: String(result.message?.text ?? result.message?.markdown ?? ''),
        line: region.startLine,
        column: region.startColumn,
      });
    }
  }
  return diagnostics;
}

/** `ruff check --output-format=json` array. */
export function parseRuffJson(data, cwd, runDir) {
  if (!Array.isArray(data)) throw bad('the ruff JSON report must be an array');
  return data.map((item) => {
    if (typeof item.filename !== 'string' || item.filename === '') throw new KitError(`trust-kit: diagnostic without a file: ruff finding ${JSON.stringify(item).slice(0, 200)}`, 2);
    return {
      file: repoRelative(cwd, path.resolve(runDir, item.filename)),
      rule: typeof item.code === 'string' && item.code !== '' ? item.code : PARSE_ERROR_RULE,
      message: String(item.message ?? ''),
      line: item.location?.row,
      column: item.location?.column,
    };
  });
}

/** `golangci-lint run --out-format=json` object. */
export function parseGolangciJson(data, cwd, runDir) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad('the golangci-lint JSON report must be an object');
  return (data.Issues ?? []).map((item) => {
    const filename = item.Pos?.Filename;
    if (typeof filename !== 'string' || filename === '') throw new KitError(`trust-kit: diagnostic without a file: golangci finding ${JSON.stringify(item).slice(0, 200)}`, 2);
    if (typeof item.FromLinter !== 'string' || item.FromLinter === '') throw bad(`a golangci finding has no FromLinter: ${JSON.stringify(item).slice(0, 200)}`);
    return { file: repoRelative(cwd, path.resolve(runDir, filename)), rule: item.FromLinter, message: String(item.Text ?? ''), line: item.Pos?.Line, column: item.Pos?.Column };
  });
}

/**
 * Parses one tool report.
 * @param {string} format one of FORMATS
 * @param {string} stdout tool output
 * @param {{cwd: string, runDir: string}} context
 */
export function parseReport(format, stdout, { cwd, runDir }) {
  if (format === 'eslint-json') return parseEslintJson(stdout, cwd);
  const data = parseJsonOutput(stdout, `${format} report`);
  if (format === 'sarif') return parseSarif(data, cwd, runDir);
  if (format === 'ruff-json') return parseRuffJson(data, cwd, runDir);
  if (format === 'golangci-json') return parseGolangciJson(data, cwd, runDir);
  throw bad(`unknown format "${format}"`);
}

/** Reads and validates the committed rule manifest. */
export function loadManifest(cwd, file) {
  if (typeof file !== 'string' || file === '') throw bad('needs "rulesManifest": a committed JSON array of the rule ids the tool enforces');
  const full = path.resolve(cwd, file);
  if (!existsSync(full)) throw bad(`rules manifest ${file} does not exist. Create it (a JSON array of rule ids) and commit it; without it update would freeze the first finding of a rule it never saw.`);
  let rules;
  try {
    rules = JSON.parse(readFileSync(full, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw bad(`rules manifest ${file} is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(rules) || rules.length === 0 || !rules.every((rule) => typeof rule === 'string' && rule !== '')) throw bad(`rules manifest ${file} must be a non-empty JSON array of rule id strings`);
  if (new Set(rules).size !== rules.length) throw bad(`rules manifest ${file} lists a rule id twice`);
  return rules;
}

function settings(config) {
  const { cwd } = config;
  if (!Array.isArray(config.command) || config.command.length === 0 || !config.command.every((part) => typeof part === 'string' && part !== '')) {
    throw bad('"command" must be a non-empty array of strings (executable first)');
  }
  if (!FORMATS.includes(config.format)) throw bad(`"format" must be one of ${FORMATS.join(', ')}`);
  if (config.cwdPerModuleDir !== undefined && (typeof config.cwdPerModuleDir !== 'string' || config.cwdPerModuleDir === '')) throw bad('"cwdPerModuleDir" must be a marker file name such as "main.tf"');
  const suppressions = (config.suppressionPatterns ?? []).map((source) => {
    try {
      return new RegExp(source);
    } catch (error) {
      throw bad(`"suppressionPatterns" entry ${JSON.stringify(source)} is not a valid regular expression: ${error.message}`);
    }
  });
  if (config.suppressionPatterns !== undefined && !Array.isArray(config.suppressionPatterns)) throw bad('"suppressionPatterns" must be an array of regex strings');
  return { cwd, command: config.command, format: config.format, marker: config.cwdPerModuleDir ?? null, suppressions, manifest: loadManifest(cwd, config.rulesManifest) };
}

/** Directories (repo-relative, "." for the root) that hold the marker file and at least one of `files`. */
export function moduleDirs(cwd, files, marker) {
  const dirs = listRepoFiles(cwd)
    .filter((file) => path.posix.basename(file) === marker && existsSync(path.join(cwd, file)))
    .map((file) => path.posix.dirname(file));
  const used = [...new Set(dirs)].filter((dir) => files.some((file) => dir === '.' || file.startsWith(`${dir}/`)));
  if (used.length === 0) throw bad(`"cwdPerModuleDir" is "${marker}" but no directory with that file holds any of the files of this run`);
  return used.sort();
}

function execute(env, runDir, runFiles) {
  const [file, ...rest] = env.command;
  const at = path.resolve(env.cwd, runDir);
  const expandIndex = rest.indexOf('{files}');
  const groups = expandIndex === -1 ? [null] : chunkArgs(runFiles, { fixedChars: rest.join(' ').length + file.length });
  return groups.map((group) => {
    const args = group === null ? rest : [...rest.slice(0, expandIndex), ...group, ...rest.slice(expandIndex + 1)];
    const result = runTool(file, args, { cwd: at, label: file });
    if (result.status !== 0 && result.status !== 1) throw bad(`"${file}" exited with code ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
    return parseReport(env.format, result.stdout, { cwd: env.cwd, runDir: at });
  });
}

export async function analyze({ cwd, files, config }) {
  const env = settings(config);
  const runDirs = env.marker === null ? ['.'] : moduleDirs(cwd, files, env.marker);
  const inRun = new Set(files);
  const found = [];
  for (const runDir of runDirs) {
    const runFiles = files.filter((file) => runDir === '.' || file.startsWith(`${runDir}/`)).map((file) => (runDir === '.' ? file : file.slice(runDir.length + 1)));
    for (const diagnostics of execute(env, runDir, runFiles)) found.push(...diagnostics);
  }
  const enabled = new Set([...env.manifest, PARSE_ERROR_RULE, DISABLE_RULE]);
  const diagnostics = [];
  for (const diagnostic of found) {
    if (!enabled.has(diagnostic.rule)) {
      throw bad(`the tool reported rule "${diagnostic.rule}" (${diagnostic.file}), which is not in ${config.rulesManifest}. The manifest is stale or the tool was upgraded: review the new rule, add it to the manifest on purpose, then run update.`);
    }
    if (inRun.has(diagnostic.file)) diagnostics.push(diagnostic);
  }
  for (const file of files) {
    if (env.suppressions.length === 0) break;
    const text = readFileSync(path.join(cwd, file), 'utf8');
    for (const pattern of env.suppressions) diagnostics.push(...directiveDiagnostics(normalizePath(file), text, pattern));
  }
  return { enabledRules: [...enabled], diagnostics };
}

export async function describeConfig({ cwd, config, files }) {
  const env = settings(config);
  let count = 0;
  for (const file of files) {
    const text = readFileSync(path.join(cwd, file), 'utf8');
    for (const pattern of env.suppressions) count += directiveDiagnostics(file, text, pattern).length;
  }
  return {
    values: { command: env.command, format: env.format, cwdPerModuleDir: env.marker, suppressionPatterns: config.suppressionPatterns ?? [] },
    sets: { rules: Object.fromEntries(env.manifest.map((rule) => [rule, true])) },
    counts: { 'disable-directive': count },
  };
}
