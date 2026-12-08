/**
 * adapter.mjs: loader and contract validator for linter adapters (DESIGN.md 3.5).
 *
 * An adapter is an ES module (built-in at `../adapters/<name>.mjs`, or repo-local at a relative path) exporting:
 *
 *   analyze({ cwd, files, roots, whole, scopes, config }) -> { enabledRules, diagnostics }
 *     cwd      absolute repo root; files are relative to it, forward slashes
 *     files    the files to lint (staged files in pre-commit, every linted file in whole mode)
 *     roots    normalized config roots; whole: true when `files` is the whole repo
 *     scopes   config `scopes` (lint a path ONLY with its own config; optional adapter support)
 *     config   the loaded kit config (common fields plus the adapter-specific keys at top level)
 *     enabledRules  COMPLETE list of every rule the adapter can report, pseudo-rules included
 *                   (`parse-error`, `disable-directive`, `unused-disable-directive`); `update` would otherwise
 *                   freeze the first violation of a rule it never saw, and the guard only protects listed rules
 *     diagnostics   [{ file, rule, message, help?, line?, column? }]
 *
 *   describeConfig({ cwd, config, files, roots, scopes }) -> { values, sets, counts }   (optional, config snapshot)
 *   fix({ cwd, target, rules, config })                                               (optional, burn-down)
 *   configKeys: string[]                                                              (optional, adapter-specific config keys)
 *
 * The wrapper returned by `loadAdapter` enforces the contract and exits 2 (KitError) on: an adapter that cannot
 * load, a crash, a non-object result, an empty or incomplete `enabledRules`, a diagnostic without a `file` or
 * `rule`, an absolute file outside the repo, and a diagnostic whose rule is not in `enabledRules`. A crash or
 * odd output is never read as "clean".
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { KitError } from './cli.mjs';
import { BUILTIN_ADAPTERS, BUILTIN_ADAPTER_KEYS, assertKnownKeys } from './config.mjs';
import { normalizePath } from './git.mjs';

export const PSEUDO_RULES = ['parse-error', 'disable-directive', 'unused-disable-directive'];

const ADAPTERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'adapters');

/** Where an adapter name resolves to: a built-in file, or a repo-local path inside `cwd`. */
export function resolveAdapterPath(config) {
  const name = config.adapter;
  if (BUILTIN_ADAPTERS.includes(name)) return path.join(ADAPTERS_DIR, `${name}.mjs`);
  if (/^\.{1,2}[\\/]/.test(name) || /\.(?:mjs|js)$/.test(name)) {
    const target = path.resolve(config.cwd, name);
    const relative = path.relative(config.cwd, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new KitError(`trust-kit: adapter "${name}" must live inside the repo (${config.cwd})`, 2);
    }
    return target;
  }
  throw new KitError(`trust-kit: unknown adapter "${name}". Use one of ${BUILTIN_ADAPTERS.join(', ')} or a relative path to a repo-local adapter module (for example ./tools/my-adapter.mjs).`, 2);
}

/**
 * Validates and normalizes an adapter result.
 * @param {unknown} result what `analyze` returned
 * @param {{cwd: string, adapter: string}} context
 * @returns {{enabledRules: string[], diagnostics: object[]}} sorted rules, repo-relative diagnostics
 */
export function validateAnalysis(result, { cwd, adapter }) {
  const bad = (message) => new KitError(`trust-kit: adapter "${adapter}" ${message}`, 2);
  if (!result || typeof result !== 'object') throw bad('returned no result object ({ enabledRules, diagnostics })');
  const { enabledRules, diagnostics } = result;
  if (!Array.isArray(enabledRules) || !enabledRules.every((rule) => typeof rule === 'string' && rule !== '')) {
    throw bad('must return "enabledRules" as an array of non-empty strings');
  }
  if (enabledRules.length === 0) throw bad('reports no enabled rules, so it would check nothing; list every rule it enforces');
  if (!Array.isArray(diagnostics)) throw bad('must return "diagnostics" as an array');
  const enabled = new Set(enabledRules);
  const normalized = diagnostics.map((diagnostic) => {
    if (!diagnostic || typeof diagnostic !== 'object') throw bad(`returned a non-object diagnostic: ${JSON.stringify(diagnostic)}`);
    if (typeof diagnostic.file !== 'string' || diagnostic.file === '') {
      throw new KitError(`trust-kit: diagnostic without a file: ${JSON.stringify(diagnostic).slice(0, 300)}`, 2);
    }
    if (typeof diagnostic.rule !== 'string' || diagnostic.rule === '') throw bad(`returned a diagnostic without a rule: ${JSON.stringify(diagnostic).slice(0, 300)}`);
    if (!enabled.has(diagnostic.rule)) {
      throw bad(`reported rule "${diagnostic.rule}" that is not in its "enabledRules" (the list must be complete, pseudo-rules included)`);
    }
    let file = diagnostic.file;
    if (path.isAbsolute(file)) {
      const relative = path.relative(cwd, file);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw bad(`reported a file outside the repo: ${diagnostic.file}`);
      file = relative;
    }
    return { ...diagnostic, file: normalizePath(file), message: String(diagnostic.message ?? '') };
  });
  return { enabledRules: [...enabled].sort(), diagnostics: normalized };
}

/**
 * Loads the adapter named by the config and returns a validating wrapper.
 * @param {object} config loaded kit config
 * @returns {Promise<{name: string, analyze: Function, describeConfig?: Function, fix?: Function}>}
 */
export async function loadAdapter(config) {
  const target = resolveAdapterPath(config);
  let module;
  try {
    module = await import(pathToFileURL(target).href);
  } catch (error) {
    throw new KitError(`trust-kit: cannot load adapter "${config.adapter}" (${target}): ${error.message}`, 2);
  }
  if (typeof module.analyze !== 'function') throw new KitError(`trust-kit: adapter "${config.adapter}" must export analyze()`, 2);
  const moduleKeys = module.configKeys ?? [];
  if (!Array.isArray(moduleKeys) || !moduleKeys.every((key) => typeof key === 'string')) {
    throw new KitError(`trust-kit: adapter "${config.adapter}" exports "configKeys" that is not an array of strings`, 2);
  }
  assertKnownKeys(config, [...(BUILTIN_ADAPTER_KEYS[config.adapter] ?? []), ...moduleKeys]);

  const wrapper = {
    name: config.adapter,
    async analyze({ files, whole }) {
      let result;
      try {
        result = await module.analyze({ cwd: config.cwd, files, roots: config.roots, whole, scopes: config.scopes, config });
      } catch (error) {
        if (error instanceof KitError) throw error;
        throw new KitError(`trust-kit: adapter "${config.adapter}" crashed: ${error?.message ?? error}. A crashed linter is never read as clean; fix the tool run and retry.`, 2);
      }
      return validateAnalysis(result, { cwd: config.cwd, adapter: config.adapter });
    },
  };
  if (typeof module.describeConfig === 'function') {
    wrapper.describeConfig = async ({ files }) => {
      let described;
      try {
        described = await module.describeConfig({ cwd: config.cwd, config, files, roots: config.roots, scopes: config.scopes });
      } catch (error) {
        if (error instanceof KitError) throw error;
        throw new KitError(`trust-kit: adapter "${config.adapter}" describeConfig crashed: ${error?.message ?? error}`, 2);
      }
      if (!described || typeof described !== 'object') throw new KitError(`trust-kit: adapter "${config.adapter}" describeConfig must return { values, sets, counts }`, 2);
      return described;
    };
  }
  if (typeof module.fix === 'function') wrapper.fix = (input) => module.fix({ cwd: config.cwd, config, ...input });
  return wrapper;
}
