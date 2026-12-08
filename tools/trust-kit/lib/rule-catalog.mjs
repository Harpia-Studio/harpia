/**
 * rule-catalog.mjs: the rule catalog (contract v1): what every gate rule flags and why it exists.
 *
 * Entry: { id, summary, reason, ticket?, level, docs? }. `id` is the exact rule id the adapter reports in
 * `enabledRules`; `summary` is one sentence (at most 200 characters); `reason` is one or two sentences (at most
 * 300); `ticket` an issue key (`^[A-Z][A-Z0-9]+-\d+$`); `level` is `L1` (architecture and boundary rules) or `L2`
 * (every other deterministic check, pseudo-rules included); `docs` an https URL. An unknown key is an error, and so
 * is an em dash anywhere in a catalog file.
 *
 * Files:
 *   - kit catalog: `<kit>/catalog/*.json`, one file per rule family, `{ "version": 1, "rules": [ ...entries ] }`,
 *     vendored with the kit. Ids are unique across all of its files.
 *   - repo catalog: `trust-rules.catalog.json` at the repo root, same shape. It describes rules the repo defines
 *     itself. An entry whose id is a kit id is an OVERRIDE and may carry only `id`, `reason` and `ticket`.
 *
 * Precedence of `reason` and `ticket` for one rule: repo catalog > comment in the repo's own config (supplied by the
 * caller, see rule-comments.mjs) > kit catalog. A ticket found in the comment text is used unless the repo catalog
 * sets one. Everything else (summary, level, docs) comes from the entry that defines the rule.
 *
 * Every violation of the format exits 2 (KitError) naming the file and the entry: a broken catalog is a setup error,
 * never read as "no documentation needed".
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KitError } from './cli.mjs';

export const CATALOG_VERSION = 1;
export const REPO_CATALOG_FILE = 'trust-rules.catalog.json';
export const LEVELS = ['L1', 'L2'];
export const SUMMARY_MAX = 200;
export const REASON_MAX = 300;
export const TICKET_PATTERN = /^[A-Z][A-Z0-9]+-\d+$/;
export const KIT_CATALOG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'catalog');

const EM_DASH = String.fromCharCode(0x2014);
const ENTRY_KEYS = ['id', 'summary', 'reason', 'ticket', 'level', 'docs'];
const OVERRIDE_KEYS = ['id', 'reason', 'ticket'];
const FILE_KEYS = ['version', 'rules'];

const bad = (where, message) => new KitError(`trust-kit: rule catalog ${where}: ${message}`, 2);

function requireText(entry, key, where, max) {
  const value = entry[key];
  if (typeof value !== 'string' || value.trim() === '') throw bad(where, `"${key}" is required and must be a non-empty string`);
  if (value.length > max) throw bad(where, `"${key}" has ${value.length} characters; the limit is ${max}`);
  return value;
}

function optionalTicket(entry, where) {
  if (entry.ticket === undefined) return undefined;
  if (typeof entry.ticket !== 'string' || !TICKET_PATTERN.test(entry.ticket)) throw bad(where, `"ticket" must look like ABC-123, got ${JSON.stringify(entry.ticket)}`);
  return entry.ticket;
}

function rejectUnknownKeys(entry, allowed, where) {
  const unknown = Object.keys(entry).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw bad(where, `unknown key(s) ${unknown.map((key) => `"${key}"`).join(', ')}. Allowed: ${allowed.join(', ')}.`);
}

/** Validates a complete entry (a rule definition). */
export function parseEntry(raw, where) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad(where, 'an entry must be an object');
  const label = `${where}${typeof raw.id === 'string' ? ` (${raw.id})` : ''}`;
  rejectUnknownKeys(raw, ENTRY_KEYS, label);
  if (typeof raw.id !== 'string' || raw.id.trim() === '') throw bad(label, '"id" is required and must be a non-empty string');
  const summary = requireText(raw, 'summary', label, SUMMARY_MAX);
  const reason = requireText(raw, 'reason', label, REASON_MAX);
  if (!LEVELS.includes(raw.level)) throw bad(label, `"level" must be one of ${LEVELS.join(', ')}, got ${JSON.stringify(raw.level)}`);
  if (raw.docs !== undefined && (typeof raw.docs !== 'string' || !/^https:\/\/\S+$/.test(raw.docs))) throw bad(label, '"docs" must be an https URL');
  const entry = { id: raw.id, summary, reason, level: raw.level };
  const ticket = optionalTicket(raw, label);
  if (ticket !== undefined) entry.ticket = ticket;
  if (raw.docs !== undefined) entry.docs = raw.docs;
  return entry;
}

/** Validates an override of a kit entry: only `reason` and `ticket` may change. */
function parseOverride(raw, where) {
  const label = `${where} (${raw.id})`;
  rejectUnknownKeys(raw, OVERRIDE_KEYS, `${label}: the id belongs to the kit catalog, so this entry is an override and`);
  const override = {};
  if (raw.reason !== undefined) override.reason = requireText(raw, 'reason', label, REASON_MAX);
  const ticket = optionalTicket(raw, label);
  if (ticket !== undefined) override.ticket = ticket;
  if (Object.keys(override).length === 0) throw bad(label, 'an override of a kit rule must set "reason" or "ticket"');
  return override;
}

/** Parses one catalog file's text into a list of raw entries. */
function parseFile(text, where) {
  if (text.includes(EM_DASH)) throw bad(where, 'contains an em dash (U+2014); use a comma, colon or parentheses');
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (error) {
    throw bad(where, `is not valid JSON: ${error.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw bad(where, 'the top level must be an object { "version": 1, "rules": [...] }');
  rejectUnknownKeys(data, FILE_KEYS, where);
  if (data.version !== CATALOG_VERSION) throw bad(where, `"version" must be ${CATALOG_VERSION}, got ${JSON.stringify(data.version)}`);
  if (!Array.isArray(data.rules)) throw bad(where, '"rules" must be an array');
  return data.rules;
}

/**
 * The kit catalog.
 * @param {string} [dir] catalog directory (default: the one next to this kit)
 * @returns {Map<string, object>} id -> entry
 */
export function loadKitCatalog(dir = KIT_CATALOG_DIR) {
  if (!existsSync(dir)) throw bad(dir, 'the kit catalog directory is missing; re-sync the kit');
  const files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  if (files.length === 0) throw bad(dir, 'holds no catalog files; re-sync the kit');
  const entries = new Map();
  const owner = new Map();
  for (const name of files) {
    const where = `${path.basename(dir)}/${name}`;
    for (const raw of parseFile(readFileSync(path.join(dir, name), 'utf8'), where)) {
      const entry = parseEntry(raw, where);
      if (entries.has(entry.id)) throw bad(where, `id "${entry.id}" is already defined in ${owner.get(entry.id)}; ids are unique across the kit catalog`);
      entries.set(entry.id, entry);
      owner.set(entry.id, where);
    }
  }
  return entries;
}

/**
 * The repo catalog, split by the kit catalog into new rules and overrides. A missing file is an empty catalog.
 * @param {string} cwd repo root
 * @param {Map<string, object>} kit result of `loadKitCatalog`
 * @returns {{rules: Map<string, object>, overrides: Map<string, {reason?: string, ticket?: string}>}}
 */
export function loadRepoCatalog(cwd, kit) {
  const rules = new Map();
  const overrides = new Map();
  const file = path.join(cwd, REPO_CATALOG_FILE);
  if (!existsSync(file)) return { rules, overrides };
  for (const raw of parseFile(readFileSync(file, 'utf8'), REPO_CATALOG_FILE)) {
    const id = raw?.id;
    if (typeof id === 'string' && (rules.has(id) || overrides.has(id))) throw bad(REPO_CATALOG_FILE, `id "${id}" appears twice`);
    if (typeof id === 'string' && kit.has(id)) overrides.set(id, parseOverride(raw, REPO_CATALOG_FILE));
    else {
      const entry = parseEntry(raw, REPO_CATALOG_FILE);
      rules.set(entry.id, entry);
    }
  }
  return { rules, overrides };
}

/** First issue key in a text, or undefined. */
export const ticketIn = (text) => /\b[A-Z][A-Z0-9]+-\d+\b/.exec(text)?.[0];

/**
 * The entry for each id, with precedence repo catalog > config comment > kit catalog applied.
 * @param {{kit: Map<string, object>, repo: {rules: Map<string, object>, overrides: Map<string, object>}, comments?: Map<string, string>}} input
 * @returns {Map<string, object>} id -> { id, summary, reason, level, ticket?, docs? }
 */
export function resolveCatalog({ kit, repo, comments = new Map() }) {
  const resolved = new Map();
  for (const [id, entry] of [...kit, ...repo.rules]) {
    const override = repo.overrides.get(id) ?? {};
    const comment = comments.get(id);
    const fromComment = comment === undefined || repo.rules.has(id) ? {} : { reason: comment, ticket: ticketIn(comment) };
    const merged = { ...entry, ...stripUndefined(fromComment), ...override };
    resolved.set(id, merged);
  }
  return resolved;
}

const stripUndefined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
