/**
 * rules-doc.mjs: renders and verifies `docs/trust-rules.md`, the generated table of every rule the gate enforces.
 *
 * Inputs (all committed, nothing is linted, so the output is deterministic: no dates, stable sort):
 *   - every gate config at the repo root (`trust-kit.config.json`, `trust-kit.<name>.config.json`);
 *   - each config's baseline: `enabledRules` is the rule list, the violation counts give the `Frozen` column;
 *   - the rule catalogs (see rule-catalog.mjs) and the comments in the repo's own configs (rule-comments.mjs).
 *
 * Output: a generated-file notice with the regenerate command, the kit version, a summary table per gate config
 * (adapter, config file, baseline file, rule count, frozen total), then one section per gate config with
 * `| Rule | What it flags | Why | Ticket | Level | Frozen |`, rows sorted by id. Pipes and newlines in text are escaped.
 * A gate config whose baseline file does not exist yet is listed with zero rules ("missing"): the ratchet itself
 * already fails for it, the doc does not repeat that.
 *
 * `evaluateRulesDoc(cwd, { write })` is the one entry point:
 *   current     the file equals a fresh render
 *   written     (write mode) the file was created or changed
 *   missing     (check mode) the file does not exist
 *   stale       (check mode) the file differs from a fresh render
 *   incomplete  an enabled rule has no catalog entry: nothing is written; `missing` lists the ids
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBaseline } from './baseline.mjs';
import { KitError } from './cli.mjs';
import { loadConfig, listGateConfigFiles, repoKitDir } from './config.mjs';
import { REPO_CATALOG_FILE, loadKitCatalog, loadRepoCatalog, resolveCatalog } from './rule-catalog.mjs';
import { configRuleComments } from './rule-comments.mjs';

export const RULES_DOC_FILE = 'docs/trust-rules.md';
const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const lf = (text) => text.replaceAll('\r\n', '\n');
const cell = (text) => String(text).replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The command that regenerates the doc in `cwd`. */
export const regenerateCommand = (cwd) => `node ${repoKitDir(cwd)}/rules-doc.mjs --write`;

function kitVersion() {
  try {
    const version = JSON.parse(readFileSync(path.join(KIT_DIR, 'kit.json'), 'utf8')).kitVersion;
    if (typeof version === 'string' && version !== '') return version;
  } catch {
    // reported below
  }
  throw new KitError(`trust-kit: ${path.join(KIT_DIR, 'kit.json')} has no readable "kitVersion"`, 2);
}

function frozenByRule(violations) {
  const totals = new Map();
  for (const rules of Object.values(violations)) for (const [rule, count] of Object.entries(rules)) totals.set(rule, (totals.get(rule) ?? 0) + count);
  return totals;
}

function readBaselineIfAny(cwd, file) {
  const full = path.resolve(cwd, file);
  return existsSync(full) ? parseBaseline(readFileSync(full, 'utf8'), file) : null;
}

/** One gate config as the doc sees it. */
async function describeGate(cwd, configFile, kit, repo) {
  const config = loadConfig(cwd, configFile);
  const baseline = readBaselineIfAny(cwd, config.baselineFile);
  const catalog = resolveCatalog({ kit, repo, comments: await configRuleComments(config) });
  const frozen = baseline ? frozenByRule(baseline.violations) : new Map();
  const enabled = baseline ? [...new Set(baseline.enabledRules)].sort(byCodeUnit) : [];
  return {
    configFile,
    adapter: config.adapter,
    baselineFile: config.baselineFile,
    baselineMissing: baseline === null,
    rules: enabled.map((id) => ({ id, entry: catalog.get(id) ?? null, frozen: frozen.get(id) ?? 0 })),
    frozenTotal: [...frozen.values()].reduce((sum, count) => sum + count, 0),
  };
}

function ruleRow({ id, entry, frozen }) {
  const summary = entry.docs ? `${entry.summary} ([docs](${entry.docs}))` : entry.summary;
  return `| \`${cell(id)}\` | ${cell(summary)} | ${cell(entry.reason)} | ${cell(entry.ticket ?? '')} | ${entry.level} | ${frozen} |`;
}

function renderGates(gates) {
  const lines = ['## Gate configs', '', '| Adapter | Config | Baseline | Rules | Frozen |', '|---|---|---|---|---|'];
  for (const gate of gates) {
    const baseline = `\`${cell(gate.baselineFile)}\`${gate.baselineMissing ? ' (missing)' : ''}`;
    lines.push(`| ${cell(gate.adapter)} | \`${cell(gate.configFile)}\` | ${baseline} | ${gate.rules.length} | ${gate.frozenTotal} |`);
  }
  for (const gate of gates) {
    lines.push('', `## ${gate.configFile} (${gate.adapter})`, '');
    lines.push(`Baseline: \`${gate.baselineFile}\`${gate.baselineMissing ? ' (missing: run the ratchet update mode)' : ''}. ${gate.rules.length} rules, ${gate.frozenTotal} frozen violations.`, '');
    if (gate.rules.length === 0) continue;
    lines.push('| Rule | What it flags | Why | Ticket | Level | Frozen |', '|---|---|---|---|---|---|');
    for (const rule of gate.rules) lines.push(ruleRow(rule));
  }
  return lines;
}

/**
 * Renders the doc for the repo at `cwd`.
 * @param {string} cwd repo root
 * @returns {Promise<{text: string, missing: {id: string, configs: string[]}[], gates: object[]}>}
 *   `missing`: enabled rule ids with no catalog entry (the text is then not usable)
 */
export async function renderRulesDoc(cwd) {
  const configFiles = listGateConfigFiles(cwd);
  if (configFiles.length === 0) throw new KitError(`trust-kit: no gate config (trust-kit.config.json or trust-kit.<name>.config.json) in ${cwd}, so there are no rules to document`, 2);
  const kit = loadKitCatalog();
  const repo = loadRepoCatalog(cwd, kit);
  const gates = [];
  for (const file of configFiles) gates.push(await describeGate(cwd, file, kit, repo));
  const absent = new Map();
  for (const gate of gates) {
    for (const rule of gate.rules.filter((item) => item.entry === null)) absent.set(rule.id, [...(absent.get(rule.id) ?? []), gate.configFile]);
  }
  const missing = [...absent].sort(([a], [b]) => byCodeUnit(a, b)).map(([id, configs]) => ({ id, configs }));
  if (missing.length > 0) return { text: '', missing, gates };
  const command = regenerateCommand(cwd);
  const lines = [
    `<!-- GENERATED FILE: do not edit by hand. Regenerate with \`${command}\`. -->`,
    '',
    '# Trust rules',
    '',
    `Every rule the gate enforces, what it flags and why it exists. Generated from the kit rule catalog, \`${REPO_CATALOG_FILE}\`, the comments in the lint configs and the baselines. Regenerate with \`${command}\`; \`${repoKitDir(cwd)}/rules-doc.mjs --check\` fails when this file is stale, and the gate runs that check.`,
    '',
    `Kit version: ${kitVersion()}`,
    '',
    ...renderGates(gates),
  ];
  return { text: `${lines.join('\n')}\n`, missing, gates };
}

/**
 * Checks (or, with `write`, regenerates) the rules doc.
 * @param {string} cwd repo root
 * @param {{write?: boolean}} [options]
 * @returns {Promise<{status: 'current'|'written'|'missing'|'stale'|'incomplete', missing: {id: string, configs: string[]}[]}>}
 */
export async function evaluateRulesDoc(cwd, { write = false } = {}) {
  const { text, missing } = await renderRulesDoc(cwd);
  if (missing.length > 0) return { status: 'incomplete', missing };
  const file = path.join(cwd, RULES_DOC_FILE);
  const existing = existsSync(file) ? lf(readFileSync(file, 'utf8')) : null;
  if (existing === text) return { status: 'current', missing };
  if (write) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return { status: 'written', missing };
  }
  return { status: existing === null ? 'missing' : 'stale', missing };
}

/**
 * The failure text for a result that is not `current` or `written`, written for the AI reader.
 * @returns {string[]} lines (empty when the status is fine)
 */
export function describeRulesDocProblem(result, cwd) {
  const command = regenerateCommand(cwd);
  if (result.status === 'incomplete') {
    return [
      '',
      `FAIL ${result.missing.length} enabled ${result.missing.length === 1 ? 'rule has' : 'rules have'} no catalog entry, so ${RULES_DOC_FILE} cannot be generated:`,
      ...result.missing.map(({ id, configs }) => `  ${id}  (enabled in ${configs.join(', ')})`),
      `Add one entry per id to ${REPO_CATALOG_FILE} (rules the repo defines itself): { "version": 1, "rules": [ { "id": "<rule id>", "summary": "<what it flags, one sentence>", "reason": "<why it exists>", "level": "L2" } ] }.`,
      'Level L1 is for architecture and boundary rules, L2 for every other check. The kit catalog already covers the pseudo-rules and the template rules.',
      `Then run \`${command}\` and commit ${RULES_DOC_FILE}.`,
      '',
    ];
  }
  if (result.status === 'missing' || result.status === 'stale') {
    return ['', `FAIL ${RULES_DOC_FILE} ${result.status === 'missing' ? 'does not exist' : 'is out of date'} (the baselines, the catalogs or the kit version changed).`, `Run \`${command}\` and commit ${RULES_DOC_FILE}. Never edit it by hand.`, ''];
  }
  return [];
}
