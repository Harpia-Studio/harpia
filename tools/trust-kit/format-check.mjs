#!/usr/bin/env node
/**
 * format-check.mjs: runs a formatter in check mode on CHANGED files only, so formatting is enforced without a
 * baseline (a formatter either passes or fails; there is no legacy debt to freeze if you only check what changed).
 *
 * Config `trust-kit-format.config.json` (the name avoids the `trust-kit.*.config.json` glob that the hook scripts
 * treat as ratchet configs), or `--config=<file>`:
 *   { "formatCommand": ["node", "node_modules/prettier/bin/prettier.cjs", "--check", "{files}"],
 *     "extensions": [".ts", ".scss", ".json"],
 *     "excludeContains": ["node_modules", "dist"],
 *     "fixCommand": "npx prettier --write {files}" }            only printed as the hint
 * `formatCommand` is an executable plus arguments, run WITHOUT a shell; the element "{files}" expands to the
 * changed files (chunked). Use `node <tool entry script>` or a real executable: `npx` and other `.cmd` shims do not
 * spawn on Windows without a shell, and this script says so instead of failing mysteriously. Unknown keys exit 2.
 *
 * Modes:
 *   pre-commit  staged files (added, copied, modified, renamed); REFUSES partially staged files (exit 1), because
 *               the formatter would read the disk copy, not what will be committed
 *   ci          files changed since the base commit (`--base`, or the usual base-sha resolution); an unknown base
 *               exits 2, never "nothing changed"
 * Formatter exit 0 passes; any other code is a failure (exit 1) with the formatter output printed. A missing
 * formatter executable exits 2.
 *
 * Usage: node format-check.mjs --mode=pre-commit|ci [--base=<sha>] [--config=<file>] [--json]
 * Exit: 0 pass, 1 unformatted or partially staged, 2 setup error.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';
import { assertGitRepo, changedNames, partiallyStagedFiles, resolveBaseSha, stagedChanges } from './lib/git.mjs';
import { chunkArgs, runTool } from './lib/tool-run.mjs';

const TOOL = 'format-check';
export const DEFAULT_FORMAT_CONFIG = 'trust-kit-format.config.json';
const KEYS = ['formatCommand', 'extensions', 'excludeContains', 'fixCommand', 'baseRef'];
const SHIMS = new Set(['npx', 'npm', 'yarn', 'pnpm', 'bunx']);

const HELP = `Usage: node format-check.mjs --mode=pre-commit|ci [--base=<sha>] [--config=${DEFAULT_FORMAT_CONFIG}] [--json]

Runs formatCommand on the changed files only. pre-commit: staged files, partial staging is refused.
ci: files changed since the base commit. Exit: 0 pass, 1 unformatted, 2 setup error.`;

/**
 * Loads the format config.
 * @param {string} cwd
 * @param {string} [file]
 */
export function loadFormatConfig(cwd, file = DEFAULT_FORMAT_CONFIG) {
  const full = path.resolve(cwd, file);
  if (!existsSync(full)) throw new KitError(`${TOOL}: ${file} not found in ${cwd}`, 2);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(full, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new KitError(`${TOOL}: ${file} is not valid JSON: ${error.message}`, 2);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new KitError(`${TOOL}: ${file}: the top level must be an object`, 2);
  const raw = Object.fromEntries(Object.entries(parsed).filter(([key]) => !key.startsWith('_')));
  const unknown = Object.keys(raw).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) throw new KitError(`${TOOL}: ${file}: unknown key(s) ${unknown.join(', ')}. Known: ${KEYS.join(', ')}`, 2);
  const list = (key, { required = false } = {}) => {
    const value = raw[key];
    if (value === undefined && !required) return [];
    if (!Array.isArray(value) || (required && value.length === 0) || !value.every((item) => typeof item === 'string' && item !== '')) {
      throw new KitError(`${TOOL}: ${file}: "${key}" must be ${required ? 'a non-empty array' : 'an array'} of non-empty strings`, 2);
    }
    return value;
  };
  const formatCommand = list('formatCommand', { required: true });
  if (!formatCommand.includes('{files}')) throw new KitError(`${TOOL}: ${file}: "formatCommand" must contain the "{files}" element`, 2);
  const extensions = list('extensions', { required: true });
  if (extensions.some((extension) => !extension.startsWith('.'))) throw new KitError(`${TOOL}: ${file}: "extensions" entries must start with "." (for example ".ts")`, 2);
  if (raw.fixCommand !== undefined && typeof raw.fixCommand !== 'string') throw new KitError(`${TOOL}: ${file}: "fixCommand" must be a string`, 2);
  return { cwd: path.resolve(cwd), file, formatCommand, extensions, excludeContains: list('excludeContains'), fixCommand: raw.fixCommand ?? null, baseRef: raw.baseRef ?? 'origin/main' };
}

const wanted = (config, file) => config.extensions.some((extension) => file.endsWith(extension)) && !config.excludeContains.some((fragment) => file.includes(fragment));

/**
 * Runs the formatter over `files`.
 * @returns {{ok: boolean, output: string}}
 */
export function runFormatter(config, files) {
  const [executable, ...rest] = config.formatCommand;
  if (SHIMS.has(path.basename(executable).replace(/\.(?:cmd|exe)$/i, ''))) {
    throw new KitError(`${TOOL}: formatCommand starts with "${executable}", a launcher that does not spawn without a shell on Windows. Use ["node", "<path to the tool's entry script>", ...] or a real executable.`, 2);
  }
  const index = rest.indexOf('{files}');
  let output = '';
  let ok = true;
  for (const group of chunkArgs(files, { fixedChars: rest.join(' ').length + executable.length })) {
    const args = [...rest.slice(0, index), ...group, ...rest.slice(index + 1)];
    const result = runTool(executable, args, { cwd: config.cwd, label: executable });
    if (result.status !== 0) {
      ok = false;
      output += `${result.stdout}${result.stderr}`;
    }
  }
  return { ok, output };
}

/**
 * CLI entry. @param {string[]} argv @param {string} cwd @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv, { tool: TOOL, values: ['mode', 'base', 'config'], flags: ['json', 'help'] });
  if (args.flags.help) {
    console.log(HELP);
    return 0;
  }
  const mode = args.values.mode;
  if (mode !== 'pre-commit' && mode !== 'ci') throw new KitError(`${TOOL}: pass --mode=pre-commit or --mode=ci`, 2);
  const config = loadFormatConfig(cwd, args.values.config);
  assertGitRepo(config.cwd);
  let files;
  if (mode === 'pre-commit') {
    files = stagedChanges(config.cwd).filter((change) => change.status !== 'D').map((change) => change.path).filter((file) => wanted(config, file));
    const partial = partiallyStagedFiles(files, config.cwd);
    if (partial.length > 0) {
      console.error(`${TOOL}: FAIL refusing partially staged file(s): ${partial.join(', ')}. The formatter would read the disk copy, not what will be committed. Stage the whole file (git add) or stash the rest, then commit again.`);
      return 1;
    }
  } else {
    const base = resolveBaseSha({ base: args.values.base, baseRef: config.baseRef, cwd: config.cwd });
    files = changedNames([base.sha, '--diff-filter=ACMR'], config.cwd).filter((file) => wanted(config, file) && existsSync(path.join(config.cwd, file)));
  }
  files.sort();
  if (files.length === 0) {
    if (args.flags.json) console.log(JSON.stringify({ tool: TOOL, mode, ok: true, files: [] }));
    else console.log(`OK ${TOOL} ${mode}: no changed files with ${config.extensions.join(', ')}.`);
    return 0;
  }
  const { ok, output } = runFormatter(config, files);
  if (args.flags.json) console.log(JSON.stringify({ tool: TOOL, mode, ok, files }));
  if (!ok) {
    console.error(output.trimEnd());
    console.error(`\n${TOOL}: FAIL some of ${files.length} changed file(s) are not formatted.${config.fixCommand ? ` Format them with \`${config.fixCommand}\` (replace {files} with the files above), stage the result and commit again.` : ' Format them with the project formatter, stage the result and commit again.'}`);
    return 1;
  }
  if (!args.flags.json) console.log(`OK ${TOOL} ${mode}: ${files.length} changed file(s) formatted.`);
  return 0;
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
