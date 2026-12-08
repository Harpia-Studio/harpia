/**
 * js-linter-common.mjs: what the JS-family adapters (eslint, oxlint, stylelint) share.
 *
 * Contract:
 *   - Pseudo-rules: `parse-error` (the linter could not parse a file), `disable-directive` (every suppression
 *     comment, found by a textual scan), `unused-disable-directive` (a suppression the linter reports as dead).
 *   - Linters are the CONSUMER's own pinned copy, found through its package.json `bin` entry and run with
 *     `process.execPath` (package `exports` hide the bin from `require.resolve`, and `.bin` shims do not spawn
 *     on Windows). A missing install exits 2 and says how to fix it.
 *   - `assertNoStrayConfig` exits 2 when the repo holds a second config source (a nested config, a legacy ignore
 *     file) so the lint run and the config snapshot always describe the SAME rules.
 *   - A rule entry's severity is normalized to 0 (off), 1 (warn) or 2 (error); an enabled rule has severity > 0.
 *   - `runChunked` runs a linter over a long file list in command-line-sized groups and returns every stdout.
 *     Only the exit codes in `okStatuses` mean "ran"; any other code throws (exit 2), never "clean".
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { KitError } from './cli.mjs';
import { DISABLE_RULE, directiveDiagnostics } from './disable-directive.mjs';
import { listRepoFiles, normalizePath } from './git.mjs';
import { lintedFiles } from './linted-files.mjs';
import { chunkArgs, runNode } from './tool-run.mjs';

export const PARSE_ERROR_RULE = 'parse-error';
export const UNUSED_DIRECTIVE_RULE = 'unused-disable-directive';
export const PSEUDO_RULE_IDS = [PARSE_ERROR_RULE, DISABLE_RULE, UNUSED_DIRECTIVE_RULE];

/**
 * Finds a linter's entry script inside the consumer's node_modules.
 * @param {{cwd: string, pkg: string, override?: string, tool: string}} input `override`: config `bin`, relative to cwd
 * @returns {string} absolute path of a JS entry file
 */
export function resolvePackageBin({ cwd, pkg, override, tool }) {
  if (override) {
    const full = path.resolve(cwd, override);
    if (!existsSync(full)) throw new KitError(`trust-kit: ${tool} "bin" points to ${override}, which does not exist (cwd ${cwd})`, 2);
    return full;
  }
  const dir = path.join(cwd, 'node_modules', ...pkg.split('/'));
  const manifestFile = path.join(dir, 'package.json');
  if (!existsSync(manifestFile)) {
    throw new KitError(`trust-kit: ${tool} is not installed (no ${pkg} in ${path.join(cwd, 'node_modules')}). Install the version this repo pins, or set "bin" in the kit config to its entry script.`, 2);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    throw new KitError(`trust-kit: cannot read ${manifestFile}: ${error.message}`, 2);
  }
  const bin = typeof manifest.bin === 'string' ? manifest.bin : (manifest.bin?.[pkg.split('/').pop()] ?? Object.values(manifest.bin ?? {})[0]);
  if (typeof bin !== 'string') throw new KitError(`trust-kit: ${manifestFile} declares no "bin"; set "bin" in the kit config`, 2);
  return path.resolve(dir, bin);
}

/**
 * Exits 2 when a second config source exists.
 * @param {{cwd: string, tool: string, explicit: string, configNames: RegExp, rootFiles?: string[]}} input
 *   `explicit`: the configured config file (repo-relative); `configNames`: base names that count as config files;
 *   `rootFiles`: root-level files that must not exist (legacy ignore files)
 */
export function assertNoStrayConfig({ cwd, tool, explicit, configNames, rootFiles = [] }) {
  for (const name of rootFiles) {
    if (existsSync(path.join(cwd, name))) {
      throw new KitError(`trust-kit: ${tool}: ${name} exists in the repo root. It can silently drop files from the run and from the config snapshot. Move its patterns into ${explicit} or delete it.`, 2);
    }
  }
  const wanted = normalizePath(explicit);
  const stray = listRepoFiles(cwd).filter((file) => {
    if (file.split('/').includes('node_modules') || file === wanted) return false;
    return configNames.test(file.split('/').pop()) && existsSync(path.join(cwd, file));
  });
  if (stray.length > 0) {
    throw new KitError(`trust-kit: ${tool}: second config source(s) found: ${stray.slice(0, 5).join(', ')}${stray.length > 5 ? ', ...' : ''}. The kit lints with ${explicit} only, so another config would make the run and the snapshot disagree. Merge or delete it.`, 2);
  }
}

/**
 * Textual scan for suppression comments.
 * @param {string} cwd
 * @param {string[]} files repo-relative
 * @param {RegExp} pattern
 */
export function scanDirectives(cwd, files, pattern) {
  const diagnostics = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(path.join(cwd, file), 'utf8');
    } catch (error) {
      throw new KitError(`trust-kit: cannot read ${file} for the suppression scan: ${error.message}`, 2);
    }
    diagnostics.push(...directiveDiagnostics(file, text, pattern));
  }
  return diagnostics;
}

/** 0 (off), 1 (warn), 2 (error) from the many spellings of a rule entry (`2`, `"error"`, `["warn", {...}]`, `"allow"`). */
export function severityOf(entry) {
  const value = Array.isArray(entry) ? entry[0] : entry && typeof entry === 'object' && 'severity' in entry ? entry.severity : entry;
  if (typeof value === 'number') return value >= 2 ? 2 : value >= 1 ? 1 : 0;
  if (typeof value !== 'string') return 0;
  const word = value.toLowerCase();
  if (word === 'error' || word === 'deny' || word === '2') return 2;
  if (word === 'warn' || word === 'warning' || word === '1') return 1;
  return 0;
}

/** Ids of the rules in a `{ id: entry }` map that are on. */
export const enabledRuleIds = (rules) => Object.entries(rules ?? {}).filter(([, entry]) => severityOf(entry) > 0).map(([id]) => id);

/** `{ id: 'off' }` for every rule in `all` that is not in `allow`: the base of a "fix only these rules" config. */
export function offRulesMap(all, allow) {
  const allowed = new Set(allow);
  return Object.fromEntries([...all].filter((id) => !allowed.has(id)).sort().map((id) => [id, 'off']));
}

/** Removes `//` and block comments and trailing commas from JSONC text, respecting strings. */
export function stripJsonComments(text) {
  let output = '';
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      output += char;
      if (char === '\\') output += text[++index] ?? '';
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      output += char;
    } else if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index++;
      output += '\n';
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 1;
    } else {
      output += char;
    }
  }
  return output.replace(/,(\s*[}\]])/g, '$1');
}

/** Reads a JSON or JSONC file; exits 2 with the file name when it is unreadable or invalid. */
export function readJsonc(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (error) {
    throw new KitError(`trust-kit: cannot read ${file}: ${error.message}`, 2);
  }
  try {
    return JSON.parse(stripJsonComments(text));
  } catch (error) {
    throw new KitError(`trust-kit: ${file} is not valid JSON or JSONC: ${error.message}`, 2);
  }
}

const TEST_FILE = /(?:\.(?:spec|test)\.|(?:^|\/)(?:tests?|__tests__|e2e)\/)/;

/**
 * Probe files for `--print-config` style calls: the first linted file of each (extension, test or not) group, at
 * most `limit`. They come from the WHOLE linted set, never from the files of one run, so `enabledRules` is the
 * same in pre-commit (a few staged files) and in check (everything); a staged spec file alone must not look like
 * "a rule was removed".
 * @param {object} config loaded kit config
 * @param {string} tool name used in messages
 */
export function stableProbeFiles(config, tool, limit = 8) {
  const picked = new Map();
  for (const file of lintedFiles(config, tool)) {
    const key = `${path.posix.extname(file)}:${TEST_FILE.test(file)}`;
    if (!picked.has(key)) picked.set(key, file);
    if (picked.size >= limit) break;
  }
  if (picked.size === 0) throw new KitError(`trust-kit: ${tool}: no linted file to probe for the effective config (roots ${JSON.stringify(config.roots)})`, 2);
  return [...picked.entries()].map(([key, file]) => ({ key, file }));
}

/** Tool-reported path to repo-relative with forward slashes; a path outside the repo exits 2. */
export function repoRelative(cwd, file) {
  const full = path.isAbsolute(file) ? file : path.resolve(cwd, file);
  const relative = path.relative(cwd, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new KitError(`trust-kit: the linter reported a file outside the repo: ${file}`, 2);
  return normalizePath(relative);
}

/**
 * Runs a Node-script linter over `files` in command-line-sized groups.
 * @param {{bin: string, args: string[], files: string[], cwd: string, okStatuses: number[]|((status: number) => boolean), tool: string, timeoutMs?: number}} input
 *   `args` come before the file list in every call; `files` may be empty (one call, no file arguments);
 *   `okStatuses` is a list of exit codes that mean "ran", or a predicate (dependency-cruiser exits with its error count)
 * @returns {string[]} stdout of each call, in order
 */
export function runChunked({ bin, args, files, cwd, okStatuses, tool, timeoutMs }) {
  const fixed = args.join(' ').length + bin.length;
  const groups = files.length === 0 ? [[]] : chunkArgs(files, { fixedChars: fixed });
  return groups.map((group) => {
    const result = runNode(bin, [...args, ...group], { cwd, label: tool, timeoutMs });
    const ran = typeof okStatuses === 'function' ? okStatuses(result.status) : okStatuses.includes(result.status);
    if (!ran) {
      throw new KitError(`trust-kit: ${tool} exited with code ${result.status} (expected ${typeof okStatuses === 'function' ? 'a status the adapter accepts' : `one of ${okStatuses.join(', ')}`}). ${(result.stderr || result.stdout).trim().slice(0, 600)}`, 2);
    }
    return result.stdout;
  });
}
