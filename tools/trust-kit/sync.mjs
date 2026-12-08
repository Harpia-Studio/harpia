#!/usr/bin/env node
/**
 * sync.mjs: vendors the kit into a repo (`<repo>/tools/trust-kit/` by default) and writes its VERSION.json.
 *
 * Source of the files:
 *   - without `--to`: the kit directory itself (`--source`, default the directory of this script), which for a
 *     plugin install is an immutable release copy; `test/` and any `*.test.mjs` are never copied;
 *   - with `--to <ref>`: the files AT THAT git ref (tag, commit, branch) of the repo that holds `--source`, read
 *     with `git show`, never from the working tree, so a consumer never receives half-done work.
 * Replace, never merge: the destination directory is removed and rewritten, so files deleted upstream disappear.
 * The destination must be inside the repo, must not be the repo root, and must already look like a kit (it holds a
 * VERSION.json or kit.json) or not exist; any other directory is refused rather than deleted.
 *
 * VERSION.json: { "version": "x.y.z", "sourceId": "ai-trust-pyramid@x.y.z", "sha256": "<hash>" }. The hash is
 * `lib/vendor-hash.mjs` over the copied files (VERSION.json excluded). It is SELF-ATTESTED: a verify step inside
 * the repo can be satisfied by an editor who rewrites files and hash together. The anchor is an outside check
 * that recomputes the hash from the source (the trust-coverage skill).
 *
 * Usage: node sync.mjs --repo <consumer> [--source <kit dir>] [--to <ref>] [--dest tools/trust-kit] [--json]
 * Exit: 0 synced, 2 setup error (bad repo, unknown ref, unsafe destination).
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { KitError, isMain, parseArgs, runCli } from './lib/cli.mjs';
import { DEFAULT_KIT_DIR } from './lib/config.mjs';
import { assertGitRepo, commitExists, git } from './lib/git.mjs';
import { VERSION_FILE, hashEntries, readDirEntries } from './lib/vendor-hash.mjs';

const TOOL = 'trust-kit-sync';
export const DEFAULT_DEST = DEFAULT_KIT_DIR;
export const SOURCE_ID_PREFIX = 'ai-trust-pyramid@';
const OWN_DIR = path.dirname(fileURLToPath(import.meta.url));

const HELP = `Usage: node sync.mjs --repo <consumer> [--source <kit dir>] [--to <ref>] [--dest ${DEFAULT_DEST}] [--json]

Copies the kit (without tests) into <repo>/${DEFAULT_DEST}, replacing the directory, and writes VERSION.json.
--to <ref>  read the files at that git ref of the repo holding the source, never the working tree.
Exit: 0 synced, 2 setup error.`;

const isTestPath = (file) => file.startsWith('test/') || file.endsWith('.test.mjs');

/**
 * The kit files to vendor and the kit version.
 * @param {{source?: string, ref?: string}} input
 * @returns {{entries: {path: string, content: Buffer}[], version: string}}
 */
export function readKitSource({ source = OWN_DIR, ref } = {}) {
  const dir = path.resolve(source);
  if (!existsSync(dir)) throw new KitError(`${TOOL}: source ${dir} does not exist`, 2);
  let entries;
  if (ref === undefined) {
    entries = readDirEntries(dir, { exclude: [VERSION_FILE] }).filter((entry) => !isTestPath(entry.path));
  } else {
    assertGitRepo(dir);
    if (ref.startsWith('-') || !commitExists(ref, dir)) throw new KitError(`${TOOL}: --to ${ref} is not a commit, tag or branch of the repo that holds ${dir}`, 2);
    const names = git(['ls-tree', '-r', '-z', '--name-only', ref, '--', '.'], { cwd: dir }).split('\0').filter(Boolean);
    entries = names
      .filter((name) => name !== VERSION_FILE && !isTestPath(name))
      .map((name) => ({ path: name, content: Buffer.from(git(['show', `${ref}:./${name}`], { cwd: dir }), 'utf8') }));
  }
  const manifest = entries.find((entry) => entry.path === 'kit.json');
  if (!manifest) throw new KitError(`${TOOL}: ${dir}${ref ? ` at ${ref}` : ''} is not a kit directory (no kit.json)`, 2);
  let version;
  try {
    version = JSON.parse(manifest.content.toString('utf8')).kitVersion;
  } catch (error) {
    throw new KitError(`${TOOL}: kit.json is not valid JSON: ${error.message}`, 2);
  }
  if (typeof version !== 'string' || version === '') throw new KitError(`${TOOL}: kit.json has no "kitVersion"`, 2);
  return { entries, version };
}

/**
 * Vendors the kit into `<repo>/<dest>`.
 * @param {{repo: string, source?: string, ref?: string, dest?: string}} input
 * @returns {{dest: string, version: string, sha256: string, files: number, sourceId: string}}
 */
export function syncKit({ repo, source = OWN_DIR, ref, dest = DEFAULT_DEST }) {
  const root = path.resolve(repo);
  assertGitRepo(root);
  const target = path.resolve(root, dest);
  const relative = path.relative(root, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new KitError(`${TOOL}: destination "${dest}" must be a folder inside the repo (not the repo root)`, 2);
  }
  const sourceDir = path.resolve(source);
  const overlaps = (a, b) => !path.relative(a, b).startsWith('..') && !path.isAbsolute(path.relative(a, b));
  if (overlaps(sourceDir, target) || overlaps(target, sourceDir)) {
    throw new KitError(`${TOOL}: the source (${sourceDir}) and the destination (${target}) overlap. Run sync from the plugin's kit directory, not from a vendored copy.`, 2);
  }
  if (existsSync(target) && !existsSync(path.join(target, VERSION_FILE)) && !existsSync(path.join(target, 'kit.json'))) {
    throw new KitError(`${TOOL}: ${target} exists and does not look like a vendored kit (no ${VERSION_FILE} or kit.json); refusing to replace it. Choose another --dest or move it away.`, 2);
  }
  const { entries, version } = readKitSource({ source: sourceDir, ref });
  const sha256 = hashEntries(entries);
  rmSync(target, { recursive: true, force: true });
  for (const entry of entries) {
    const full = path.join(target, ...entry.path.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, entry.content);
  }
  const sourceId = `${SOURCE_ID_PREFIX}${version}`;
  writeFileSync(path.join(target, VERSION_FILE), `${JSON.stringify({ version, sourceId, sha256 }, null, 2)}\n`);
  return { dest: target, version, sha256, files: entries.length, sourceId };
}

/**
 * CLI entry. @param {string[]} argv @param {string} cwd @returns {Promise<number>} exit code
 */
export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const args = parseArgs(argv, { tool: TOOL, values: ['repo', 'source', 'to', 'dest'], flags: ['json', 'help'] });
  if (args.flags.help) {
    console.log(HELP);
    return 0;
  }
  if (!args.values.repo) throw new KitError(`${TOOL}: pass --repo <consumer repo> (try --help)`, 2);
  const result = syncKit({ repo: path.resolve(cwd, args.values.repo), source: args.values.source ? path.resolve(cwd, args.values.source) : OWN_DIR, ref: args.values.to, dest: args.values.dest });
  if (args.flags.json) console.log(JSON.stringify(result));
  else console.log(`${TOOL}: vendored ${result.sourceId} (${result.files} files, sha256 ${result.sha256.slice(0, 12)}) into ${result.dest}. Commit it on its own, with the version in the message.`);
  return 0;
}

if (isMain(import.meta.url)) await runCli(TOOL, () => main());
