/**
 * pattern.mjs: the text-rule adapter. Any file type, any language: "this text must not appear".
 *
 * Config (kit config, adapter "pattern"):
 *   rules: [{ id, pattern, flags?, include?: [globs], exclude?: [globs], stripComments?: "auto"|"none",
 *             message, help, maxTotal? }]
 *   forbiddenChars: [{ id, chars, include?, exclude?, message?, help? }]   preset for single-character bans
 *                   (`chars` is a string of the banned characters, written with JSON unicode escapes)
 *
 * Contract:
 *   - enabledRules = the rule ids (no pseudo-rules: there is no suppression comment for a text rule). One
 *     diagnostic per match, with the 1-based line and column.
 *   - `include` and `exclude` are globs over the repo-relative path (`**` + `/` crosses folders; an entry without
 *     `*` is a path prefix). Default include: every file.
 *   - `stripComments: "auto"` (default) blanks comments per file extension with a quote-aware stripper (positions
 *     are kept), so a documentation mention of a banned call never counts; `"none"` scans prose as written.
 *     Quote handling is line-based for ' and " (a quote never spans lines) and multi-line for template strings.
 *     JS and TS files also skip regex literals (a `///` is not a line comment). The stripper stays a text
 *     heuristic: back a security-relevant ban with an AST linter adapter (see references/bypass-holes.md).
 *   - Never scans: node_modules, dist, coverage, .angular, .terraform, .git, lockfiles, minified or generated files
 *     (a `@generated` or `Code generated` marker in the first lines), binary files (NUL byte), nor the gate's own
 *     baseline and snapshot files. An unreadable file exits 2.
 *   - `maxTotal` (whole repo only): a second ceiling that must equal the baseline sum. A total above it exits 1
 *     ("lower it, never raise it"); raising it shows up as LOOSENED in the config snapshot (a `counts` entry).
 *   - describeConfig: each rule's detection definition (pattern, flags, include, exclude, stripComments) is hashed
 *     into the `rules` set, so narrowing a rule or dropping one is LOOSENED in the config snapshot.
 *   - Zero-width matches are ignored; a rule id that is duplicated or a pattern that is not a valid regex exits 2.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { hashOf } from '../lib/canonical-json.mjs';
import { KitError } from '../lib/cli.mjs';
import { matchesScope } from '../lib/scope.mjs';

export const configKeys = [];

const RULE_KEYS = ['id', 'pattern', 'flags', 'include', 'exclude', 'stripComments', 'message', 'help', 'maxTotal'];
const CHARS_KEYS = ['id', 'chars', 'include', 'exclude', 'message', 'help'];
const SKIP_DIRECTORIES = ['node_modules', 'dist', 'coverage', '.angular', '.terraform', '.git'];
const LOCKFILES = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|composer\.lock|Gemfile\.lock|[^/]*\.lock\.hcl)$/;
const GENERATED_NAME = /(?:\.min\.(?:js|css)|\.map|\.generated\.[^/.]+|\.pb\.go|_pb2\.py)$/;
const GENERATED_MARKER = /@generated|Code generated .* DO NOT EDIT/;
const GATE_ARTIFACT = /(?:^|\/)(?:trust-baseline[^/]*\.json|config-snapshot[^/]*\.json)$/;

const C_LIKE = { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'", '`'] };
const JS_LIKE = { ...C_LIKE, regex: true };
const SYNTAX_BY_EXTENSION = new Map();
const register = (syntax, extensions) => extensions.forEach((extension) => SYNTAX_BY_EXTENSION.set(extension, syntax));
register(JS_LIKE, ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
register(C_LIKE, ['.java', '.kt', '.kts', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.swift', '.scala', '.dart', '.groovy', '.scss', '.less', '.php']);
register({ line: [], block: [['/*', '*/']], quotes: ['"', "'"] }, ['.css']);
register({ line: ['#'], block: [], quotes: ['"', "'"] }, ['.py', '.rb', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.ps1', '.r', '.pl', '.conf', '.ini', '.cfg', '.mk', '.dockerfile', '.env']);
register({ line: ['#', '//'], block: [['/*', '*/']], quotes: ['"', "'"] }, ['.tf', '.tfvars', '.hcl']);
register({ line: [], block: [['<!--', '-->']], quotes: [] }, ['.html', '.htm', '.xml', '.svg', '.vue', '.md', '.markdown']);
register({ line: ['--'], block: [['/*', '*/']], quotes: ["'", '"'] }, ['.sql']);

const bad = (message) => new KitError(`trust-kit: adapter "pattern": ${message}`, 2);

const REGEX_PRECEDERS = '(,=:[!&|?{};+-*%<>~^';
const REGEX_KEYWORD = /(?:^|[^\w$])(?:return|typeof|case|void|delete|throw|in|of|else|do|yield|await)$/;

/** Index of the closing slash when a regex literal starts at `index`, else -1 (a division, or no literal on this line). */
function regexLiteralEnd(text, index) {
  if (text[index + 1] === '/' || text[index + 1] === '*') return -1;
  let back = index - 1;
  while (back >= 0 && (text[back] === ' ' || text[back] === '\t')) back--;
  const previous = back >= 0 ? text[back] : '';
  if (previous !== '' && previous !== '\n' && !REGEX_PRECEDERS.includes(previous) && !REGEX_KEYWORD.test(text.slice(Math.max(0, back - 9), back + 1))) return -1;
  let inClass = false;
  for (let at = index + 1; at < text.length; at++) {
    const char = text[at];
    if (char === '\n') return -1;
    if (char === '\\') at++;
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) return at;
  }
  return -1;
}

/**
 * Replaces comment text with spaces (newlines kept) so match positions stay valid.
 * @param {string} text
 * @param {{line: string[], block: string[][], quotes: string[]}} syntax
 */
export function stripComments(text, syntax) {
  const out = [];
  let index = 0;
  let quote = null;
  const blank = (from, to) => {
    for (let at = from; at < to; at++) out.push(text[at] === '\n' || text[at] === '\r' ? text[at] : ' ');
  };
  while (index < text.length) {
    const char = text[index];
    if (quote !== null) {
      out.push(char);
      if (char === '\\') {
        if (index + 1 < text.length) out.push(text[index + 1]);
        index += 2;
        continue;
      }
      if (char === quote || (char === '\n' && quote !== '`')) quote = null;
      index++;
      continue;
    }
    if (syntax.regex && char === '/') {
      const end = regexLiteralEnd(text, index);
      if (end !== -1) {
        out.push(text.slice(index, end + 1));
        index = end + 1;
        continue;
      }
    }
    const block = syntax.block.find(([open]) => text.startsWith(open, index));
    if (block) {
      const end = text.indexOf(block[1], index + block[0].length);
      const stop = end === -1 ? text.length : end + block[1].length;
      blank(index, stop);
      index = stop;
      continue;
    }
    const line = syntax.line.find((open) => text.startsWith(open, index));
    if (line) {
      let stop = text.indexOf('\n', index);
      if (stop === -1) stop = text.length;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (syntax.quotes.includes(char)) quote = char;
    out.push(char);
    index++;
  }
  return out.join('');
}

const syntaxOf = (file) => {
  const base = path.posix.basename(file);
  if (base === 'Dockerfile' || base.startsWith('Dockerfile.')) return SYNTAX_BY_EXTENSION.get('.sh');
  return SYNTAX_BY_EXTENSION.get(path.posix.extname(file).toLowerCase());
};

const stringList = (value, key, id, fallback) => {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item !== '')) throw bad(`rule "${id}": "${key}" must be an array of non-empty strings`);
  return value;
};

const hex = (char) => char.codePointAt(0).toString(16);

/**
 * Validates the config and returns the rules ready to run.
 * @param {object} config loaded kit config
 * @returns {{id: string, regex: RegExp, source: object, include: string[], exclude: string[], strip: 'auto'|'none', message: string, help: string, maxTotal: number|null}[]}
 */
export function normalizeRules(config) {
  const raw = [];
  if (config.rules !== undefined) {
    if (!Array.isArray(config.rules)) throw bad('"rules" must be an array');
    for (const rule of config.rules) {
      if (!rule || typeof rule !== 'object') throw bad('every entry of "rules" must be an object');
      const unknown = Object.keys(rule).filter((key) => !RULE_KEYS.includes(key) && !key.startsWith('_'));
      if (unknown.length > 0) throw bad(`rule "${rule.id}": unknown key(s) ${unknown.join(', ')}. Known: ${RULE_KEYS.join(', ')}`);
      raw.push(rule);
    }
  }
  if (config.forbiddenChars !== undefined) {
    if (!Array.isArray(config.forbiddenChars)) throw bad('"forbiddenChars" must be an array of { id, chars }');
    for (const entry of config.forbiddenChars) {
      if (!entry || typeof entry !== 'object' || typeof entry.chars !== 'string' || entry.chars === '') throw bad('every "forbiddenChars" entry needs a non-empty "chars" string');
      const unknown = Object.keys(entry).filter((key) => !CHARS_KEYS.includes(key) && !key.startsWith('_'));
      if (unknown.length > 0) throw bad(`forbiddenChars "${entry.id}": unknown key(s) ${unknown.join(', ')}. Known: ${CHARS_KEYS.join(', ')}`);
      const escaped = [...entry.chars].map((char) => `\\u{${hex(char)}}`).join('');
      raw.push({
        id: entry.id,
        pattern: `[${escaped}]`,
        flags: 'u',
        include: entry.include,
        exclude: entry.exclude,
        stripComments: 'none',
        message: entry.message ?? `Forbidden character ${[...entry.chars].map((char) => `U+${hex(char).toUpperCase().padStart(4, '0')}`).join(', ')}.`,
        help: entry.help ?? 'Remove the character or write it another way.',
      });
    }
  }
  if (raw.length === 0) throw bad('has no rules; add "rules" or "forbiddenChars" (an adapter that checks nothing would read as clean)');
  const seen = new Set();
  return raw.map((rule) => {
    if (typeof rule.id !== 'string' || rule.id === '') throw bad('every rule needs a non-empty string "id"');
    if (seen.has(rule.id)) throw bad(`duplicate rule id "${rule.id}"`);
    seen.add(rule.id);
    if (typeof rule.pattern !== 'string' || rule.pattern === '') throw bad(`rule "${rule.id}": "pattern" must be a non-empty string`);
    const flags = rule.flags ?? '';
    let regex;
    try {
      regex = new RegExp(rule.pattern, flags.includes('g') ? flags : `${flags}g`);
    } catch (error) {
      throw bad(`rule "${rule.id}": invalid pattern or flags: ${error.message}`);
    }
    const strip = rule.stripComments ?? 'auto';
    if (strip !== 'auto' && strip !== 'none') throw bad(`rule "${rule.id}": "stripComments" must be "auto" or "none"`);
    if (rule.maxTotal !== undefined && (!Number.isInteger(rule.maxTotal) || rule.maxTotal < 0)) throw bad(`rule "${rule.id}": "maxTotal" must be a non-negative integer`);
    const include = stringList(rule.include, 'include', rule.id, ['**/*']);
    const exclude = stringList(rule.exclude, 'exclude', rule.id, []);
    return {
      id: rule.id,
      regex,
      include,
      exclude,
      strip,
      source: { pattern: rule.pattern, flags, include, exclude, stripComments: strip },
      message: typeof rule.message === 'string' ? rule.message : `Matches the banned pattern ${rule.pattern}.`,
      help: typeof rule.help === 'string' ? rule.help : 'Rewrite the text so it no longer matches this rule.',
      maxTotal: rule.maxTotal ?? null,
    };
  });
}

const appliesTo = (rule, file) => rule.include.some((glob) => matchesScope(file, glob)) && !rule.exclude.some((glob) => matchesScope(file, glob));

/** Whether the adapter never scans `file` (vendored, generated, lock or gate files). */
export function isSkippedPath(file) {
  const segments = file.split('/');
  return SKIP_DIRECTORIES.some((dir) => segments.includes(dir)) || LOCKFILES.test(file) || GENERATED_NAME.test(file) || GATE_ARTIFACT.test(file);
}

function readText(cwd, file) {
  let buffer;
  try {
    buffer = readFileSync(path.join(cwd, file));
  } catch (error) {
    throw new KitError(`trust-kit: adapter "pattern": cannot read ${file}: ${error.message}`, 2);
  }
  if (buffer.subarray(0, 8000).includes(0)) return null;
  const text = buffer.toString('utf8').replace(/^﻿/, '');
  return GENERATED_MARKER.test(text.slice(0, 400)) ? null : text;
}

export async function analyze({ cwd, files, whole, config }) {
  const rules = normalizeRules(config);
  const diagnostics = [];
  const totals = new Map(rules.map((rule) => [rule.id, 0]));
  for (const file of files) {
    if (isSkippedPath(file)) continue;
    const applicable = rules.filter((rule) => appliesTo(rule, file));
    if (applicable.length === 0) continue;
    const text = readText(cwd, file);
    if (text === null) continue;
    const syntax = syntaxOf(file);
    const stripped = syntax ? stripComments(text, syntax) : text;
    for (const rule of applicable) {
      const source = rule.strip === 'none' ? text : stripped;
      rule.regex.lastIndex = 0;
      for (const match of source.matchAll(rule.regex)) {
        if (match[0] === '') continue;
        const before = source.slice(0, match.index);
        const line = before.split('\n').length;
        const column = match.index - (before.lastIndexOf('\n') + 1) + 1;
        diagnostics.push({ file, rule: rule.id, message: rule.message, help: rule.help, line, column });
        totals.set(rule.id, totals.get(rule.id) + 1);
      }
    }
  }
  if (whole) {
    for (const rule of rules) {
      const total = totals.get(rule.id);
      if (rule.maxTotal !== null && total > rule.maxTotal) {
        throw new KitError(`trust-kit: rule "${rule.id}" has ${total} matches, above its "maxTotal" ceiling of ${rule.maxTotal}. Fix the new matches; the ceiling only ever goes down (it must equal the baseline sum for this rule).`, 1);
      }
    }
  }
  return { enabledRules: rules.map((rule) => rule.id), diagnostics };
}

export async function describeConfig({ config }) {
  const rules = normalizeRules(config);
  return {
    values: {},
    sets: { rules: Object.fromEntries(rules.map((rule) => [rule.id, hashOf(rule.source)])) },
    counts: Object.fromEntries(rules.filter((rule) => rule.maxTotal !== null).map((rule) => [`maxTotal.${rule.id}`, rule.maxTotal])),
  };
}
