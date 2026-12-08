#!/usr/bin/env node
/**
 * verify-vendor.mjs: checks that the vendored kit directory still matches the hash in its VERSION.json, and that
 * every kit config in the repo loads with the vendored loader. Runs in pre-push and CI.
 *
 * Why: the agent working in a consumer repo must not be able to edit the gate it is judged by. A hand edit of any
 * kit file (or a deleted or added one: the FILE SET is part of the hash) fails here with the instruction to restore
 * the kit from its source instead.
 *
 * Limit, stated openly: this check is SELF-ATTESTED. VERSION.json lives inside the copy, so someone who changes a
 * kit file can rewrite the hash in the same commit. It catches accidents and lazy edits. The anchor is an outside
 * check that recomputes the hash from the source version (the trust-coverage skill reports TAMPERED), plus
 * CODEOWNERS on the kit directory.
 *
 * Config check: each `trust-kit.config.json` and `trust-kit.<name>.config.json` in --repo is loaded with the
 * vendored loader and adapter (a malformed or unknown key exits 2 here, not in the middle of a burn-down);
 * `trust-kit.commit.config.json` and `trust-kit-format.config.json` are validated by their own loaders.
 *
 * Usage: node verify-vendor.mjs [--dir <kit dir>] [--repo <repo>] [--json]
 *   --dir defaults to the directory of this script (the vendored kit), --repo to the current directory.
 * Exit: 0 intact, 1 hash mismatch, 2 setup error (no VERSION.json, unreadable files, a bad kit config).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadCommitConfig } from './commit-msg-guard.mjs';
import { loadAdapter } from './lib/adapter.mjs';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';
import { loadConfig } from './lib/config.mjs';
import { VERSION_FILE, hashDir } from './lib/vendor-hash.mjs';
import { DEFAULT_FORMAT_CONFIG, loadFormatConfig } from './format-check.mjs';

const TOOL = 'verify-vendor';
const OWN_DIR = path.dirname(fileURLToPath(import.meta.url));
const HELP = `Usage: node verify-vendor.mjs [--dir <kit dir>] [--repo <repo>] [--json]

Recomputes the sha256 of the vendored kit and compares it with VERSION.json; also loads every trust-kit config of
the repo. Exit: 0 intact, 1 modified, 2 setup error.`;

/** Reads and validates a kit VERSION.json. */
export function readVersionFile(dir) {
  const file = path.join(dir, VERSION_FILE);
  if (!existsSync(file)) {
    throw new KitError(`${TOOL}: ${file} not found: the kit is not vendored here. Install it with the ratchet-gate installer or sync.mjs.`, 2);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new KitError(`${TOOL}: ${file} is not valid JSON: ${error.message}`, 2);
  }
  for (const key of ['version', 'sourceId', 'sha256']) {
    if (typeof data?.[key] !== 'string' || data[key] === '') throw new KitError(`${TOOL}: ${file} has no "${key}" string`, 2);
  }
  if (!/^[0-9a-f]{64}$/.test(data.sha256)) throw new KitError(`${TOOL}: ${file}: "sha256" must be 64 hex characters`, 2);
  return data;
}

/** Kit config files in a repo root (not the commit or format configs). */
export function kitConfigFiles(repo) {
  return readdirSync(repo)
    .filter((name) => /^trust-kit(?:\.[^/]+)?\.config\.json$/.test(name) && name !== 'trust-kit.commit.config.json')
    .sort();
}

/**
 * CLI entry. @param {string[]} argv @param {string} cwd @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv, { tool: TOOL, values: ['dir', 'repo'], flags: ['json', 'help'] });
  if (args.flags.help) {
    console.log(HELP);
    return 0;
  }
  const dir = path.resolve(cwd, args.values.dir ?? OWN_DIR);
  const repo = path.resolve(cwd, args.values.repo ?? cwd);
  const version = readVersionFile(dir);
  const actual = hashDir(dir, { exclude: [VERSION_FILE] });
  const result = { tool: TOOL, dir, version: version.version, sourceId: version.sourceId, expected: version.sha256, actual, ok: actual === version.sha256, configs: [] };
  if (!result.ok) {
    if (args.flags.json) console.log(JSON.stringify(result));
    console.error(`${TOOL}: FAIL the vendored kit in ${dir} differs from ${version.sourceId} (expected sha256 ${version.sha256.slice(0, 12)}, found ${actual.slice(0, 12)}).`);
    console.error('A kit file was edited, added or deleted. Never edit the vendored kit: restore it with `node <plugin>/skills/ratchet-gate/scripts/kit/sync.mjs --repo . ` (or the installer) from the version above, and put any real change in the kit source.');
    return 1;
  }
  for (const file of kitConfigFiles(repo)) {
    const config = loadConfig(repo, file);
    await loadAdapter(config);
    result.configs.push(file);
  }
  if (existsSync(path.join(repo, 'trust-kit.commit.config.json'))) {
    loadCommitConfig(repo);
    result.configs.push('trust-kit.commit.config.json');
  }
  if (existsSync(path.join(repo, DEFAULT_FORMAT_CONFIG))) {
    loadFormatConfig(repo);
    result.configs.push(DEFAULT_FORMAT_CONFIG);
  }
  if (args.flags.json) console.log(JSON.stringify(result));
  else console.log(`OK ${TOOL}: ${version.sourceId} intact (sha256 ${actual.slice(0, 12)}), ${result.configs.length} kit config(s) load.`);
  return 0;
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
