/**
 * oxlint.mjs: oxlint through the consumer's own pinned install.
 *
 * Config keys: `oxlintConfig` (required, an explicit config file), `typeAware` (an object, for example
 * `{ "tsconfig": "tsconfig.json" }`: its presence adds `--type-aware` to the main run; config is data, not a toggle),
 * `bin` (optional entry script), and the common key `scopes`:
 * `[{ config, include: [prefix] }]` lints those paths ONLY with that scope's own config (for example one rule over
 * a legacy folder); the main config must ignore them.
 *
 * Contract:
 *   - Runs `node <oxlint bin> -c <config> --format json --no-ignore --report-unused-disable-directives`. The bin is
 *     found through the package.json `bin` entry and spawned with `process.execPath` (package `exports` hide it,
 *     `.bin` shims do not spawn on Windows). `--no-ignore` is ALWAYS passed: oxlint can read a stray
 *     `.eslintignore` and silently drop files, so a root `.eslintignore` exits 2 as well, and so does any nested
 *     oxlint config. (`.gitignore` is still honored during directory walks: a documented residual.)
 *   - Rule ids are normalized to `plugin/rule` (`eslint(no-debugger)` becomes `eslint/no-debugger`,
 *     `typescript-eslint(x)` becomes `typescript/x`, a bare config key `no-debugger` becomes `eslint/no-debugger`).
 *   - enabledRules = rules turned on at the TOP LEVEL of `--print-config` AND rules turned on only inside an
 *     `overrides` entry (an override-only rule once counted as "just enabled" and was refrozen), for the main
 *     config and every scope config, plus the pseudo-rules. A rule a category turns on without naming it is not
 *     in `--print-config`'s `rules`: it surfaces as "not in enabledRules" (exit 2, loud). List the rules.
 *   - A diagnostic without a code is `parse-error`, or `unused-disable-directive` when its message says so;
 *     each suppression comment is a `disable-directive` (textual scan).
 *   - describeConfig: `sets.rules` (top level) and `sets.overrideRules` (keyed `<files>::<rule>`), `sets.jsPlugins`
 *     (a set: print-config order depends on the checkout path), `values` (plugins, categories, env, globals,
 *     ignorePatterns, override file globs), `counts.disable-directive`.
 *   - fix({ target, rules }): `--fix` with a derived config that keeps only the allowlist (plain `--fix` applies
 *     other rules' fixes and can mangle code).
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonicalJson } from '../lib/canonical-json.mjs';
import { KitError } from '../lib/cli.mjs';
import { DIRECTIVE_PATTERNS } from '../lib/disable-directive.mjs';
import { PARSE_ERROR_RULE, PSEUDO_RULE_IDS, UNUSED_DIRECTIVE_RULE, assertNoStrayConfig, enabledRuleIds, readJsonc, repoRelative, resolvePackageBin, runChunked, scanDirectives, severityOf } from '../lib/js-linter-common.mjs';
import { inAnyScope } from '../lib/scope.mjs';
import { parseJsonOutput, runNode } from '../lib/tool-run.mjs';

export const configKeys = ['typeAware'];

const TOOL = 'oxlint';
const CONFIG_NAMES = /^\.oxlintrc(?:\.jsonc?)?$|^oxlint\.config\.[cm]?[jt]s$/;
const PLUGIN_ALIASES = { 'typescript-eslint': 'typescript', '@typescript-eslint': 'typescript', 'react-perf': 'react_perf', 'jsx-a11y': 'jsx_a11y' };

/** `eslint(no-debugger)`, `eslint/no-debugger`, `no-debugger`, `@typescript-eslint/x` -> `plugin/rule`. */
export function canonicalRuleId(raw) {
  const text = String(raw).trim();
  const call = /^([^()\s]+)\(([^()\s]+)\)$/.exec(text);
  let plugin;
  let rule;
  if (call) [, plugin, rule] = call;
  else if (text.includes('/')) {
    const slash = text.lastIndexOf('/');
    plugin = text.slice(0, slash);
    rule = text.slice(slash + 1);
  } else {
    plugin = 'eslint';
    rule = text;
  }
  plugin = plugin.replace(/^eslint-plugin-/, '');
  return `${PLUGIN_ALIASES[plugin] ?? plugin}/${rule}`;
}

function prepare(config) {
  const { cwd } = config;
  if (typeof config.oxlintConfig !== 'string' || config.oxlintConfig === '') {
    throw new KitError(`trust-kit: ${config.configFile}: adapter "oxlint" needs "oxlintConfig" (an explicit config file)`, 2);
  }
  const explicit = [config.oxlintConfig, ...config.scopes.map((scope) => scope.config)];
  for (const file of explicit) if (!existsSync(path.resolve(cwd, file))) throw new KitError(`trust-kit: oxlint config "${file}" does not exist (cwd ${cwd})`, 2);
  assertNoStrayConfig({ cwd, tool: TOOL, explicit: config.oxlintConfig, configNames: CONFIG_NAMES, rootFiles: ['.eslintignore'] });
  return { cwd, bin: resolvePackageBin({ cwd, pkg: 'oxlint', override: config.bin, tool: TOOL }), main: config.oxlintConfig, scopes: config.scopes, typeAware: config.typeAware };
}

/**
 * Parses `oxlint --format json` output into adapter diagnostics.
 * @param {string} stdout
 * @param {string} cwd
 */
export function parseOxlintJson(stdout, cwd) {
  const data = parseJsonOutput(stdout, 'oxlint');
  if (!data || typeof data !== 'object' || !Array.isArray(data.diagnostics)) throw new KitError('trust-kit: oxlint JSON output must be an object with a "diagnostics" array', 2);
  return data.diagnostics.map((item) => {
    if (typeof item.filename !== 'string' || item.filename === '') throw new KitError(`trust-kit: oxlint diagnostic without a filename: ${JSON.stringify(item).slice(0, 200)}`, 2);
    const message = String(item.message ?? '');
    let rule;
    if (typeof item.code === 'string' && item.code !== '') rule = canonicalRuleId(item.code);
    else if (/^Unused (?:eslint|oxlint)-disable directive/i.test(message)) rule = UNUSED_DIRECTIVE_RULE;
    else rule = PARSE_ERROR_RULE;
    const span = item.labels?.[0]?.span;
    return { file: repoRelative(cwd, item.filename), rule, message, help: typeof item.help === 'string' ? item.help : undefined, line: span?.line, column: span?.column };
  });
}

/**
 * Rule ids a printed oxlint config turns on: top level and inside `overrides`.
 * @param {object} printed parsed `--print-config` output
 * @returns {{top: string[], overrides: {files: string, rule: string}[]}}
 */
export function rulesOfPrintedConfig(printed) {
  if (!printed || typeof printed !== 'object') throw new KitError('trust-kit: oxlint --print-config did not return an object', 2);
  const top = enabledRuleIds(printed.rules).map(canonicalRuleId);
  const overrides = [];
  for (const entry of printed.overrides ?? []) {
    const files = canonicalJson(entry.files ?? []);
    for (const id of enabledRuleIds(entry.rules)) overrides.push({ files, rule: canonicalRuleId(id) });
  }
  return { top, overrides };
}

function printConfig(env, configFile) {
  const result = runNode(env.bin, ['-c', configFile, '--print-config'], { cwd: env.cwd, label: TOOL });
  if (result.status !== 0) throw new KitError(`trust-kit: oxlint --print-config exited ${result.status}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`, 2);
  return parseJsonOutput(result.stdout, 'oxlint --print-config');
}

function typeAwareArgs(typeAware) {
  if (typeAware === undefined) return [];
  if (!typeAware || typeof typeAware !== 'object' || Array.isArray(typeAware)) throw new KitError('trust-kit: oxlint "typeAware" must be an object such as { "tsconfig": "tsconfig.json" } (config is data, not a boolean toggle)', 2);
  return ['--type-aware', ...(typeof typeAware.tsconfig === 'string' ? ['--tsconfig', typeAware.tsconfig] : [])];
}

const scopeIncludes = (env) => env.scopes.flatMap((scope) => scope.include);

export async function analyze({ cwd, files, config }) {
  const env = prepare(config);
  const diagnostics = [];
  const baseArgs = ['--format', 'json', '--no-ignore', '--report-unused-disable-directives'];
  const runWith = (configFile, subset, extra = []) => {
    if (subset.length === 0) return;
    for (const stdout of runChunked({ bin: env.bin, args: ['-c', configFile, ...baseArgs, ...extra], files: subset, cwd, okStatuses: [0, 1], tool: TOOL })) diagnostics.push(...parseOxlintJson(stdout, cwd));
  };
  const excluded = scopeIncludes(env);
  runWith(env.main, files.filter((file) => !inAnyScope(file, excluded)), typeAwareArgs(env.typeAware));
  for (const scope of env.scopes) runWith(scope.config, files.filter((file) => inAnyScope(file, scope.include)));
  diagnostics.push(...scanDirectives(cwd, files, DIRECTIVE_PATTERNS.js));

  const enabled = new Set(PSEUDO_RULE_IDS);
  for (const configFile of [env.main, ...env.scopes.map((scope) => scope.config)]) {
    const { top, overrides } = rulesOfPrintedConfig(printConfig(env, configFile));
    for (const id of top) enabled.add(id);
    for (const { rule } of overrides) enabled.add(rule);
  }
  return { enabledRules: [...enabled], diagnostics };
}

export async function describeConfig({ cwd, config, files }) {
  const env = prepare(config);
  const rules = {};
  const overrideRules = {};
  const jsPlugins = {};
  let main = null;
  for (const configFile of [env.main, ...env.scopes.map((scope) => scope.config)]) {
    const printed = printConfig(env, configFile);
    main ??= printed;
    const prefix = configFile === env.main ? '' : `${configFile}::`;
    for (const [id, entry] of Object.entries(printed.rules ?? {})) if (severityOf(entry) > 0) rules[`${prefix}${canonicalRuleId(id)}`] = canonicalJson(entry);
    for (const entry of printed.overrides ?? []) {
      for (const [id, value] of Object.entries(entry.rules ?? {})) if (severityOf(value) > 0) overrideRules[`${prefix}${canonicalJson(entry.files ?? [])}::${canonicalRuleId(id)}`] = canonicalJson(value);
    }
    for (const plugin of printed.jsPlugins ?? []) jsPlugins[typeof plugin === 'string' ? plugin : canonicalJson(plugin)] = true;
  }
  return {
    values: {
      plugins: main.plugins ?? null,
      categories: main.categories ?? null,
      env: main.env ?? null,
      globals: main.globals ?? null,
      ignorePatterns: main.ignorePatterns ?? null,
      overrideFiles: (main.overrides ?? []).map((entry) => entry.files ?? null),
    },
    sets: { rules, overrideRules, jsPlugins },
    counts: { 'disable-directive': scanDirectives(cwd, files, DIRECTIVE_PATTERNS.js).length },
  };
}

/**
 * A config for a fix pass: the repo config's plugins and environment, every category off, only the allowlisted
 * rules on (severity and options taken from the repo config, top level or overrides).
 * @param {object} base parsed repo config
 * @param {string[]} allow rule ids
 */
export function buildFixOnlyConfig(base, allow) {
  const wanted = new Map(allow.map((id) => [canonicalRuleId(id), id]));
  const rules = {};
  const take = (map) => {
    for (const [id, entry] of Object.entries(map ?? {})) if (wanted.has(canonicalRuleId(id)) && severityOf(entry) > 0) rules[id] = entry;
  };
  take(base.rules);
  for (const entry of base.overrides ?? []) take(entry.rules);
  for (const id of allow) {
    if (!Object.keys(rules).some((key) => canonicalRuleId(key) === canonicalRuleId(id))) throw new KitError(`trust-kit: oxlint fix(): rule "${id}" is not enabled in the repo config, so it cannot be fixed`, 2);
  }
  const categories = Object.fromEntries(Object.keys(base.categories ?? {}).map((name) => [name, 'off']));
  return { ...(base.plugins ? { plugins: base.plugins } : {}), ...(base.jsPlugins ? { jsPlugins: base.jsPlugins } : {}), ...(base.env ? { env: base.env } : {}), ...(base.globals ? { globals: base.globals } : {}), categories, rules };
}

export async function fix({ cwd, config, target, rules }) {
  if (!Array.isArray(rules) || rules.length === 0) throw new KitError('trust-kit: oxlint fix() needs a non-empty rule allowlist', 2);
  const env = prepare(config);
  const derived = buildFixOnlyConfig(readJsonc(path.resolve(cwd, env.main)), rules);
  const dir = mkdtempSync(path.join(tmpdir(), 'trust-kit-oxlint-fix-'));
  try {
    const temp = path.join(dir, '.oxlintrc.json');
    writeFileSync(temp, `${JSON.stringify(derived, null, 2)}\n`);
    runChunked({ bin: env.bin, args: ['-c', temp, '--fix', '--no-ignore'], files: [target], cwd, okStatuses: [0, 1], tool: `${TOOL} --fix` });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { fixed: true };
}
