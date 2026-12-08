#!/usr/bin/env node
/**
 * commit-msg-guard.mjs: a git `commit-msg` hook that rejects AI attribution in commit messages, and optionally
 * enforces a subject format. Level: check. Zero baseline by construction (history is not rewritten).
 *
 * Rejected (case-insensitive, per line, `#` comment lines ignored as git does):
 *   - trailers `Co-Authored-By`, `Co-Developed-by`, `Assisted-by`, `Generated-by`, `Signed-off-by`, `Reviewed-by`,
 *     `Tested-by`, `Reported-by`, `Acked-by`, `Suggested-by` whose value names an AI vendor or
 *     tool (claude, anthropic, openai, chatgpt, gpt-n, copilot, gemini, codex, cursor, aider, devin, windsurf,
 *     "AI assistant/agent/bot/model/tool", llm) or the address noreply@anthropic.com. A HUMAN co-author passes.
 *   - attribution lines such as "Generated with Claude Code" (with or without an emoji)
 *   - links to claude.com/claude-code or claude.ai/code
 *   - when `subjectPattern` or `types` is configured: a subject that does not match. Git's own messages (`Merge `,
 *     `Revert "`, `fixup! `, `squash! `, `amend! `) skip the format check but never the attribution check.
 *
 * Config (optional) `trust-kit.commit.config.json` in the repo root, or `--config=<file>`:
 *   { "aiNames": ["extra-tool"],            names added to the built-in list (plain words, not regexes)
 *     "subjectPattern": "^(feat|fix): .+",   OR
 *     "types": ["feat", "fix", "docs"],      builds `^(?:\S+ )?(?:type)(?:\([^)]+\))?!?: .+` (a gitmoji prefix is allowed)
 *     "subjectHint": "feat(scope): subject" shown when the format check fails }
 * Giving both `subjectPattern` and `types`, or an unknown key, exits 2.
 *
 * Limit, stated openly: `git commit --no-verify` skips every hook; CI is the backstop for what reaches the remote.
 * Usage: node commit-msg-guard.mjs <message-file> [--config=<file>]
 * Exit: 0 pass, 1 violation, 2 setup error (no message file, bad config).
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';

const TOOL = 'commit-msg-guard';
export const DEFAULT_COMMIT_CONFIG = 'trust-kit.commit.config.json';
const CONFIG_KEYS = ['aiNames', 'subjectPattern', 'types', 'subjectHint'];

const BUILTIN_AI_NAMES = ['claude(?: code)?', 'anthropic', 'openai', 'chatgpt', 'gpt-?\\d\\w*', 'copilot', 'gemini', 'codex', 'cursor(?: agent)?', 'aider', 'devin(?:-ai)?', 'windsurf', 'ai (?:assistant|agent|bot|model|tool)', 'llm'];
const TRAILER = /^\s*(co-authored-by|co-developed-by|assisted-by|generated-by|signed-off-by|reviewed-by|tested-by|reported-by|acked-by|suggested-by)\s*:\s*(.*)$/i;
const ATTRIBUTION = /\b(?:generated|created|written|authored|made|built|assisted|co-authored)\s+(?:with|by|using)\b/i;
const VENDOR_URL = /claude\.com\/claude-code|claude\.ai\/code/i;
const AUTO_MESSAGE = /^(?:Merge |Revert "|fixup! |squash! |amend! )/;
const SCISSORS = /^# -+ >8 -+$/;

const HELP = `Usage: node commit-msg-guard.mjs <message-file> [--config=${DEFAULT_COMMIT_CONFIG}]

Rejects AI attribution (trailers naming an AI vendor or tool, "Generated with ..." lines, vendor links) and, when
configured, a subject that does not match the format. Wire it as the commit-msg hook: it receives the message file.
Exit: 0 pass, 1 violation, 2 setup error.`;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Loads the optional commit config.
 * @param {string} cwd
 * @param {string} [file] config path relative to cwd; a missing explicit file exits 2, a missing default is fine
 */
export function loadCommitConfig(cwd, file) {
  const name = file ?? DEFAULT_COMMIT_CONFIG;
  const full = path.resolve(cwd, name);
  if (!existsSync(full)) {
    if (file !== undefined) throw new KitError(`${TOOL}: config ${file} not found in ${cwd}`, 2);
    return { aiNames: [], subjectRegex: null, hint: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(full, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new KitError(`${TOOL}: ${name} is not valid JSON: ${error.message}`, 2);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new KitError(`${TOOL}: ${name}: the top level must be an object`, 2);
  const raw = Object.fromEntries(Object.entries(parsed).filter(([key]) => !key.startsWith('_')));
  const unknown = Object.keys(raw).filter((key) => !CONFIG_KEYS.includes(key));
  if (unknown.length > 0) throw new KitError(`${TOOL}: ${name}: unknown key(s) ${unknown.join(', ')}. Known: ${CONFIG_KEYS.join(', ')}`, 2);
  const aiNames = raw.aiNames ?? [];
  if (!Array.isArray(aiNames) || !aiNames.every((item) => typeof item === 'string' && item !== '')) throw new KitError(`${TOOL}: ${name}: "aiNames" must be an array of non-empty strings`, 2);
  if (raw.subjectPattern !== undefined && raw.types !== undefined) throw new KitError(`${TOOL}: ${name}: give "subjectPattern" or "types", not both`, 2);
  let subjectRegex = null;
  if (raw.subjectPattern !== undefined) {
    try {
      subjectRegex = new RegExp(String(raw.subjectPattern), 'u');
    } catch (error) {
      throw new KitError(`${TOOL}: ${name}: "subjectPattern" is not a valid regular expression: ${error.message}`, 2);
    }
  }
  if (raw.types !== undefined) {
    if (!Array.isArray(raw.types) || raw.types.length === 0 || !raw.types.every((item) => typeof item === 'string' && /^[\w-]+$/.test(item))) throw new KitError(`${TOOL}: ${name}: "types" must be a non-empty array of words such as "feat"`, 2);
    subjectRegex = new RegExp(`^(?:\\S+ )?(?:${raw.types.map(escapeRegex).join('|')})(?:\\([^)]+\\))?!?: .+`, 'u');
  }
  if (raw.subjectHint !== undefined && typeof raw.subjectHint !== 'string') throw new KitError(`${TOOL}: ${name}: "subjectHint" must be a string`, 2);
  return { aiNames, subjectRegex, hint: raw.subjectHint ?? (raw.types ? `<type>(<scope>): <subject>, type one of ${raw.types.join(', ')}` : null) };
}

const aiRegexOf = (extraNames) =>
  new RegExp(`\\b(?:${[...BUILTIN_AI_NAMES, ...extraNames.map(escapeRegex)].join('|')})\\b|noreply@anthropic\\.com`, 'i');

/** The text git would keep: comment lines and everything after the scissors line removed. */
export function cleanMessage(text) {
  const kept = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (SCISSORS.test(line)) break;
    if (!line.startsWith('#')) kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Checks a commit message.
 * @param {string} text raw message file content
 * @param {{aiNames?: string[], subjectRegex?: RegExp|null, hint?: string|null}} [options] result of `loadCommitConfig`
 * @returns {{line: number, text: string, problem: string, fix: string}[]} violations, empty when the message passes
 */
export function checkMessage(text, { aiNames = [], subjectRegex = null, hint = null } = {}) {
  const ai = aiRegexOf(aiNames);
  const violations = [];
  const lines = cleanMessage(text).split('\n');
  lines.forEach((line, index) => {
    const trailer = TRAILER.exec(line);
    if (trailer && ai.test(trailer[2])) {
      violations.push({ line: index + 1, text: line.trim(), problem: `AI co-author trailer (${trailer[1]})`, fix: 'Delete the trailer. Commits carry the human author only; a human co-author line is fine.' });
    } else if (ATTRIBUTION.test(line) && ai.test(line)) {
      violations.push({ line: index + 1, text: line.trim(), problem: 'AI attribution line', fix: 'Delete the line. Describe the change, not the tool that helped write it.' });
    } else if (VENDOR_URL.test(line)) {
      violations.push({ line: index + 1, text: line.trim(), problem: 'link to an AI coding tool', fix: 'Delete the link.' });
    }
  });
  if (subjectRegex) {
    const subjectIndex = lines.findIndex((line) => line.trim() !== '');
    const subject = subjectIndex === -1 ? '' : lines[subjectIndex].trim();
    if (subject !== '' && !AUTO_MESSAGE.test(subject) && !subjectRegex.test(subject)) {
      violations.push({ line: subjectIndex + 1, text: subject, problem: 'subject does not match the required format', fix: hint ? `Write the subject as ${hint}.` : `Write a subject that matches ${subjectRegex}.` });
    }
  }
  return violations;
}

/**
 * CLI entry. @param {string[]} argv @param {string} cwd @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv, { tool: TOOL, values: ['config'], flags: ['help'], positional: true });
  if (args.flags.help) {
    console.log(HELP);
    return 0;
  }
  if (args.rest.length !== 1) throw new KitError(`${TOOL}: pass exactly one commit message file (git gives it to the commit-msg hook as $1)`, 2);
  const messageFile = path.resolve(cwd, args.rest[0]);
  if (!existsSync(messageFile)) throw new KitError(`${TOOL}: message file ${args.rest[0]} not found`, 2);
  const options = loadCommitConfig(cwd, args.values.config);
  const violations = checkMessage(readFileSync(messageFile, 'utf8'), options);
  if (violations.length === 0) return 0;
  console.error(`${TOOL}: the commit message was rejected (${violations.length} problem${violations.length === 1 ? '' : 's'}):`);
  for (const violation of violations) {
    console.error(`  line ${violation.line}: ${violation.problem}: ${violation.text}`);
    console.error(`    ${violation.fix}`);
  }
  console.error('Fix the message and commit again. (git commit --no-verify skips this hook, and CI is the backstop.)');
  return 1;
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
