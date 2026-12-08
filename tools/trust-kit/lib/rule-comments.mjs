/**
 * rule-comments.mjs: the "why" a repo already wrote next to its rules, collected without running any linter.
 *
 *   - JSONC linter configs (`oxlintConfig`, `stylelintConfig`, scope configs): a `//` comment block IMMEDIATELY above
 *     a `"rule/id": ...` key (no blank line between) is that rule's reason. Several comment lines are joined with
 *     a space. The first occurrence of a key wins (a rule repeated in an override keeps its top-level comment).
 *   - dependency-cruiser: the `comment` field of a `forbidden` rule, keyed by the rule `name`.
 *   - ESLint (a JS config) and repo-local adapters contribute nothing: describe those rules in the repo catalog.
 *
 * The result is a Map id -> text. rule-catalog.mjs decides how it ranks against the catalogs.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadCruiseConfig } from '../adapters/depcruise.mjs';
import { KitError } from './cli.mjs';

const RULE_KEY = /^"([^"\\]+)"\s*:/;

/** Rule key -> the comment block right above it, in a JSONC text. */
export function extractJsoncRuleComments(text) {
  const comments = new Map();
  let pending = [];
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('//')) {
      const note = trimmed.replace(/^\/\/+\s?/, '').trim();
      if (note !== '') pending.push(note);
      continue;
    }
    const key = RULE_KEY.exec(trimmed)?.[1];
    if (key !== undefined && pending.length > 0 && !comments.has(key)) comments.set(key, pending.join(' '));
    pending = [];
  }
  return comments;
}

function mergeFirstWins(target, source) {
  for (const [id, text] of source) if (!target.has(id)) target.set(id, text);
}

function readJsoncComments(cwd, file) {
  if (typeof file !== 'string' || file === '') return new Map();
  const full = path.resolve(cwd, file);
  if (!existsSync(full)) return new Map();
  try {
    return extractJsoncRuleComments(readFileSync(full, 'utf8'));
  } catch (error) {
    throw new KitError(`trust-kit: cannot read ${file} to collect rule comments: ${error.message}`, 2);
  }
}

/**
 * Reasons written in the files a gate config points at.
 * @param {object} config loaded kit config (`loadConfig`)
 * @returns {Promise<Map<string, string>>} rule id -> comment text
 */
export async function configRuleComments(config) {
  const comments = new Map();
  if (config.adapter === 'oxlint') {
    for (const file of [config.oxlintConfig, ...config.scopes.map((scope) => scope.config)]) mergeFirstWins(comments, readJsoncComments(config.cwd, file));
  } else if (config.adapter === 'stylelint') {
    mergeFirstWins(comments, readJsoncComments(config.cwd, config.stylelintConfig));
  } else if (config.adapter === 'depcruise' && typeof config.depcruiseConfig === 'string') {
    const cruise = await loadCruiseConfig(config.cwd, config.depcruiseConfig);
    for (const rule of Array.isArray(cruise?.forbidden) ? cruise.forbidden : []) {
      if (typeof rule?.name === 'string' && typeof rule.comment === 'string' && rule.comment.trim() !== '') comments.set(rule.name, rule.comment.trim());
    }
  }
  return comments;
}
