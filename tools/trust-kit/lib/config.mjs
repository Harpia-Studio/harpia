/**
 * config.mjs: loader and validator for the kit config (`trust-kit.config.json`, `trust-kit.<name>.config.json`).
 *
 * Contract:
 *   - The config is data: keys starting with `_` (for example `_comment`) are ignored; there are no boolean toggles.
 *   - Common keys are validated here. Adapter-specific keys are checked after the adapter loads, by
 *     `assertKnownKeys`, against the adapter's exported `configKeys` (and a built-in table). An unknown key exits 2
 *     so a typo fails loud instead of silently doing nothing.
 *   - Hint commands (`fixCommand`, `updateCommand`) come from here, never hardcoded to a package manager.
 *   - Paths: `roots` are normalized (`./src`, `src/` and `.\src` are the same root); "." is the whole repo.
 *   - The returned object spreads the adapter-specific keys at top level next to the normalized common fields,
 *     so adapters read `config.rules`, `config.eslintConfig`, ... and the kit reads `config.roots`, ...
 *   - `config.name` names the config for its snapshot: `trust-kit.config.json` -> adapter name,
 *     `trust-kit.<x>.config.json` -> `x`, any other file -> its stem.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KitError } from './cli.mjs';

export const DEFAULT_CONFIG_FILE = 'trust-kit.config.json';
export const DEFAULT_BASELINE_FILE = 'trust-baseline.json';
export const DEFAULT_BASE_REF = 'origin/main';
/** Where the kit is vendored in a consumer repo unless `.trust-pyramid/config.json` says otherwise. */
export const DEFAULT_KIT_DIR = 'tools/trust-kit';
/** Gate configs at the repo root: `trust-kit.config.json` and `trust-kit.<name>.config.json`. */
export const GATE_CONFIG_PATTERN = /^trust-kit(?:\.[\w-]+)?\.config\.json$/;
/** The commit-message guard config lives next to the gate configs but is not a gate. */
export const COMMIT_CONFIG_FILE = 'trust-kit.commit.config.json';
/** A root of "." means the whole repository through `git ls-files`. */
export const REPO_ROOT = '.';

/** Keys every kit config may use; adapter keys are added per adapter. */
export const COMMON_KEYS = [
  'adapter', 'roots', 'extensions', 'excludeContains', 'baseline', 'baseRef', 'fixCommand', 'updateCommand',
  'relatedTestCommand', 'typecheckCommands', 'moduleRoots', 'safeFixRules', 'scopes', 'protectedConfigGlobs', 'proof',
];

/** Adapter-specific keys of the built-in adapters. An adapter module may export `configKeys` to add more. */
export const BUILTIN_ADAPTER_KEYS = {
  pattern: ['rules', 'forbiddenChars'],
  eslint: ['eslintConfig', 'bin'],
  oxlint: ['oxlintConfig', 'typeAware', 'bin'],
  sarif: ['command', 'format', 'rulesManifest', 'cwdPerModuleDir', 'suppressionPatterns'],
  depcruise: ['depcruiseConfig'],
  stylelint: ['stylelintConfig'],
};
export const BUILTIN_ADAPTERS = Object.keys(BUILTIN_ADAPTER_KEYS);

const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** `./src`, `src\app` and `src/` all name the root `src`; file paths are git-style (forward slashes, no `./`). */
export const normalizeRoot = (root) => root.replaceAll('\\', '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '') || REPO_ROOT;

const bad = (name, message) => new KitError(`trust-kit: ${name}: ${message}`, 2);

function requireStringArray(raw, key, name, { allowEmpty = false } = {}) {
  const value = raw[key];
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || !value.every((item) => typeof item === 'string' && item !== '')) {
    throw bad(name, `"${key}" must be ${allowEmpty ? 'an array' : 'a non-empty array'} of non-empty strings`);
  }
  return value;
}

/** Name used for the snapshot file and messages. */
function configName(file, adapter) {
  const stem = path.basename(file).replace(/\.json$/i, '');
  const adapterStem = path.basename(adapter, path.extname(adapter));
  if (stem === 'trust-kit.config') return adapterStem;
  const match = /^trust-kit\.(.+)\.config$/.exec(stem);
  return (match ? match[1] : stem).replace(/[^A-Za-z0-9._-]/g, '-');
}

/**
 * Hint printed after a failure: how to re-run the ratchet in update mode, relative to `cwd`.
 * Only a fallback: the kit config sets `updateCommand` when the repo has its own wrapper.
 */
function defaultUpdateCommand(cwd, file) {
  const script = path.relative(cwd, path.join(KIT_DIR, 'ratchet.mjs')).replaceAll('\\', '/');
  const configArg = file === DEFAULT_CONFIG_FILE ? '' : ` --config=${file}`;
  return `node ${script} --mode=update${configArg}`;
}

/**
 * Loads and validates the kit config.
 * @param {string} [cwd] repo root holding the config
 * @param {string} [file] config file name relative to cwd (default `trust-kit.config.json`)
 * @returns {object} normalized config (see the file header); `config.raw` is the parsed JSON without `_` keys
 */
export function loadConfig(cwd = process.cwd(), file = DEFAULT_CONFIG_FILE) {
  const full = path.resolve(cwd, file);
  if (!existsSync(full)) throw new KitError(`trust-kit: ${file} not found in ${cwd}`, 2);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(full, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw bad(file, `is not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw bad(file, 'the top level must be an object');
  const raw = Object.fromEntries(Object.entries(parsed).filter(([key]) => !key.startsWith('_')));
  const name = file;

  if (typeof raw.adapter !== 'string' || raw.adapter === '') throw bad(name, '"adapter" must be a non-empty string');
  const roots = requireStringArray(raw, 'roots', name).map(normalizeRoot);
  const extensions = raw.extensions === undefined ? [] : requireStringArray(raw, 'extensions', name, { allowEmpty: true });
  if (extensions.some((extension) => !extension.startsWith('.'))) throw bad(name, '"extensions" entries must start with "." (for example ".ts")');
  const excludeContains = raw.excludeContains === undefined ? [] : requireStringArray(raw, 'excludeContains', name, { allowEmpty: true });
  const baselineFile = raw.baseline ?? DEFAULT_BASELINE_FILE;
  if (typeof baselineFile !== 'string' || baselineFile === '') throw bad(name, '"baseline" must be a non-empty string');
  const baseRef = raw.baseRef ?? DEFAULT_BASE_REF;
  if (typeof baseRef !== 'string' || baseRef === '' || baseRef.startsWith('-')) throw bad(name, '"baseRef" must be a ref name');

  const fixCommand = raw.fixCommand === undefined ? null : raw.fixCommand;
  if (fixCommand !== null && typeof fixCommand !== 'string') throw bad(name, '"fixCommand" must be a string or null');
  const updateCommand = raw.updateCommand ?? defaultUpdateCommand(path.resolve(cwd), file);
  if (typeof updateCommand !== 'string' || updateCommand === '') throw bad(name, '"updateCommand" must be a non-empty string');
  const relatedTestCommand = raw.relatedTestCommand ?? null;
  if (relatedTestCommand !== null && (typeof relatedTestCommand !== 'string' || !relatedTestCommand.includes('{files}'))) {
    throw bad(name, '"relatedTestCommand" must be a string containing the {files} placeholder, or null');
  }
  const typecheckCommands = raw.typecheckCommands === undefined ? [] : requireStringArray(raw, 'typecheckCommands', name, { allowEmpty: true });
  const moduleRoots = raw.moduleRoots === undefined ? null : requireStringArray(raw, 'moduleRoots', name).map(normalizeRoot);
  const safeFixRules = raw.safeFixRules === undefined ? [] : requireStringArray(raw, 'safeFixRules', name, { allowEmpty: true });

  const scopes = raw.scopes ?? [];
  const validScope = (scope) =>
    typeof scope?.config === 'string' && Array.isArray(scope.include) && scope.include.length > 0 && scope.include.every((item) => typeof item === 'string' && item !== '');
  if (!Array.isArray(scopes) || !scopes.every(validScope)) throw bad(name, '"scopes" must be an array of { "config": string, "include": string[] }');

  const protectedConfigGlobs = raw.protectedConfigGlobs === undefined ? [] : requireStringArray(raw, 'protectedConfigGlobs', name, { allowEmpty: true });
  const protectedConfigPatterns = protectedConfigGlobs.map((source) => {
    try {
      return new RegExp(source);
    } catch (error) {
      throw bad(name, `"protectedConfigGlobs" entry ${JSON.stringify(source)} is not a valid regular expression: ${error.message}`);
    }
  });
  if (raw.proof !== undefined && (!raw.proof || typeof raw.proof !== 'object' || Array.isArray(raw.proof))) {
    throw bad(name, '"proof" must be an object { file, content, rule }');
  }

  const normalized = {
    cwd: path.resolve(cwd),
    configFile: file,
    name: configName(file, raw.adapter),
    adapter: raw.adapter,
    roots,
    extensions,
    excludeContains,
    baselineFile,
    baseRef,
    fixCommand,
    updateCommand,
    relatedTestCommand,
    typecheckCommands,
    moduleRoots,
    safeFixRules,
    scopes,
    protectedConfigGlobs,
    protectedConfigPatterns,
    raw,
  };
  return { ...raw, ...normalized };
}

/**
 * Exits 2 when the config holds a key that neither the common set nor the adapter knows.
 * @param {{raw: object, configFile: string, adapter: string}} config result of `loadConfig`
 * @param {string[]} adapterKeys keys the adapter reads (its `configKeys` export plus the built-in table)
 */
export function assertKnownKeys(config, adapterKeys) {
  const known = new Set([...COMMON_KEYS, ...adapterKeys]);
  const unknown = Object.keys(config.raw).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw bad(config.configFile, `unknown key(s) ${unknown.map((key) => `"${key}"`).join(', ')} for adapter "${config.adapter}". Known keys: ${[...known].sort().join(', ')}. Prefix a key with "_" to leave a note.`);
  }
}

/** Gate config files at the root of `cwd`, sorted by name (the commit-message config is not a gate). */
export function listGateConfigFiles(cwd) {
  return readdirSync(cwd, { withFileTypes: true })
    .filter((entry) => entry.isFile() && GATE_CONFIG_PATTERN.test(entry.name) && entry.name !== COMMIT_CONFIG_FILE)
    .map((entry) => entry.name)
    .sort();
}

/** The kit directory as the repo sees it: `kitDir` of `.trust-pyramid/config.json`, else `tools/trust-kit`. */
export function repoKitDir(cwd) {
  const file = path.join(cwd, '.trust-pyramid', 'config.json');
  if (!existsSync(file)) return DEFAULT_KIT_DIR;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new KitError(`trust-kit: .trust-pyramid/config.json is not valid JSON: ${error.message}`, 2);
  }
  return typeof parsed?.kitDir === 'string' && parsed.kitDir !== '' ? parsed.kitDir.replaceAll('\\', '/').replace(/\/+$/, '') : DEFAULT_KIT_DIR;
}

/** `config-snapshot.<name>.json`: the committed effective-config snapshot of this config. */
export const snapshotFileOf = (config) => `config-snapshot.${config.name}.json`;

/** Gate-owned data files that are never linted (the baseline and this config's snapshot). */
export const gateArtifacts = (config) => new Set([config.baselineFile.replaceAll('\\', '/'), snapshotFileOf(config)]);

/** Whether `file` (repo-relative, forward slashes) is under the roots, has a linted extension and is not excluded. */
export function isLintedFile(config, file) {
  const extensionOk = config.extensions.length === 0 || config.extensions.some((extension) => file.endsWith(extension));
  const rootOk = config.roots.some((root) => root === REPO_ROOT || file === root || file.startsWith(`${root}/`));
  return (
    extensionOk &&
    rootOk &&
    !config.excludeContains.some((fragment) => file.includes(fragment)) &&
    !gateArtifacts(config).has(file) &&
    !file.startsWith('.git/') &&
    !file.split('/').includes('node_modules')
  );
}
