/**
 * git.mjs: the only place the kit talks to git. Every call is an argument array (no shell), uses
 * `core.quotepath=false`, and reads NUL-separated output so odd file names survive on Windows and POSIX.
 *
 * Contract:
 *   - `git()` throws a KitError (exit 2) on any git failure; `gitMaybe()` returns `{ok, stdout}`.
 *   - Paths returned to callers are relative to `cwd`, forward slashes, no leading "./" (`--relative`).
 *   - `showAt` returns null ONLY when the object does not exist; any other git failure throws.
 *   - `resolveBaseSha` order: `--base`, TRUST_BASE_SHA, GITHUB_BASE_SHA, CI_MERGE_REQUEST_DIFF_BASE_SHA,
 *     BITBUCKET_PR_DESTINATION_COMMIT, else `git merge-base HEAD <baseRef>`. A sha that is not a commit in
 *     this checkout (shallow clone, wrong sha) exits 2: it is never read as "no baseline at the base".
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { KitError } from './cli.mjs';

const BASE_ARGS = ['-c', 'core.quotepath=false'];

/** `./a\b` -> `a/b`. */
export const normalizePath = (file) => file.replaceAll('\\', '/').replace(/^(\.\/)+/, '');

function run(args, { cwd, input }) {
  return execFileSync('git', [...BASE_ARGS, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Runs git and returns stdout; throws KitError(2) when git fails.
 * @param {string[]} args
 * @param {{cwd?: string, input?: string}} [options]
 */
export function git(args, { cwd = process.cwd(), input } = {}) {
  try {
    return run(args, { cwd, input });
  } catch (error) {
    const detail = String(error.stderr || error.message).trim();
    throw new KitError(`git ${args.join(' ')} failed in ${cwd}: ${detail}`, 2);
  }
}

/** Runs git; never throws. @returns {{ok: boolean, stdout: string}} */
export function gitMaybe(args, { cwd = process.cwd(), input } = {}) {
  try {
    return { ok: true, stdout: run(args, { cwd, input }) };
  } catch (error) {
    return { ok: false, stdout: String(error.stdout ?? '') };
  }
}

/** Throws KitError(2) when `cwd` is not inside a git work tree. */
export function assertGitRepo(cwd) {
  const result = gitMaybe(['rev-parse', '--is-inside-work-tree'], { cwd });
  if (!result.ok || result.stdout.trim() !== 'true') throw new KitError(`${cwd} is not inside a git work tree`, 2);
}

/** Whether a git object spec (`rev:path`, `:path`, `<sha>^{commit}`) exists. */
export function objectExists(spec, cwd) {
  assertGitRepo(cwd);
  return gitMaybe(['cat-file', '-e', spec], { cwd }).ok;
}

const splitNul = (text) => text.split('\0').filter((part) => part !== '');

/**
 * Staged changes (`git diff --cached -M --diff-filter=ACMRD`), paths relative to cwd.
 * @returns {{status: 'A'|'C'|'M'|'R'|'D', path: string, from?: string}[]}
 */
export function stagedChanges(cwd) {
  const tokens = splitNul(git(['diff', '--cached', '--name-status', '-M', '--diff-filter=ACMRD', '-z', '--relative'], { cwd }));
  const entries = [];
  for (let index = 0; index < tokens.length; ) {
    const status = tokens[index++];
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = normalizePath(tokens[index++]);
      const to = normalizePath(tokens[index++]);
      entries.push({ status: status[0], path: to, from });
    } else {
      entries.push({ status: status[0], path: normalizePath(tokens[index++]) });
    }
  }
  return entries;
}

/** Files whose working-tree content differs from the index (unstaged edits), relative to cwd. */
export function unstagedFiles(cwd) {
  return new Set(splitNul(git(['diff', '--name-only', '-z', '--relative'], { cwd })).map(normalizePath));
}

/** Staged files that also carry unstaged edits: the hook would lint the disk, not the index. */
export function partiallyStagedFiles(lintedStaged, cwd) {
  const unstaged = unstagedFiles(cwd);
  return lintedStaged.filter((file) => unstaged.has(file)).sort();
}

/** Whether git tracks `file` (it is in the index). */
export function isTracked(file, cwd) {
  return splitNul(git(['ls-files', '-z', '--', file], { cwd })).length > 0;
}

/** Git's view of the work tree: tracked plus untracked-not-ignored paths (existence on disk is the caller's check). */
export function listRepoFiles(cwd) {
  return splitNul(git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd })).map(normalizePath);
}

/**
 * Content of `file` at a revision, or in the index when `revision` is null. Null only when absent there.
 * @param {string|null} revision commit-ish, or null for the index
 * @param {string} file path relative to cwd
 * @param {string} cwd
 */
export function showAt(revision, file, cwd) {
  const spec = revision === null ? `:./${file}` : `${revision}:./${file}`;
  if (!objectExists(spec, cwd)) return null;
  return git(['show', spec], { cwd }).replace(/^﻿/, '');
}

/** Whether `revision` names a commit. */
export const commitExists = (revision, cwd) => objectExists(`${revision}^{commit}`, cwd);

/** Names changed by a diff, repo-root relative (lint config files may live outside cwd). */
export function changedNames(diffArgs, cwd) {
  return splitNul(git(['diff', '--name-only', '-z', ...diffArgs], { cwd })).map(normalizePath);
}

/** Map(new path -> old path) of the renames in a diff, paths relative to cwd. */
export function renameMap(diffArgs, cwd) {
  const tokens = splitNul(git(['diff', '--name-status', '-M', '--diff-filter=R', '-z', '--relative', ...diffArgs], { cwd }));
  const renames = new Map();
  for (let index = 0; index + 2 < tokens.length; index += 3) {
    renames.set(normalizePath(tokens[index + 2]), normalizePath(tokens[index + 1]));
  }
  return renames;
}

const BASE_ENV = ['TRUST_BASE_SHA', 'GITHUB_BASE_SHA', 'CI_MERGE_REQUEST_DIFF_BASE_SHA', 'BITBUCKET_PR_DESTINATION_COMMIT'];

/**
 * Resolves the commit a change is compared against.
 * @param {{base?: string, env?: Record<string,string|undefined>, baseRef?: string, cwd: string}} input
 * @returns {{sha: string, source: string}}
 */
export function resolveBaseSha({ base, env = process.env, baseRef = 'origin/main', cwd }) {
  const candidates = [['--base', base], ...BASE_ENV.map((name) => [name, env[name]])];
  const found = candidates.find(([, value]) => typeof value === 'string' && value.trim() !== '');
  if (found) {
    const [source, value] = found;
    const sha = value.trim();
    if (sha.startsWith('-') || !commitExists(sha, cwd)) {
      throw new KitError(`base ${sha} (from ${source}) is not a commit in this checkout. In CI fetch the full history (fetch-depth: 0) or pass the right sha; an unknown base is never read as "no baseline".`, 2);
    }
    return { sha, source };
  }
  const result = gitMaybe(['merge-base', 'HEAD', baseRef], { cwd });
  const sha = result.stdout.trim();
  if (!result.ok || sha === '') {
    throw new KitError(`cannot resolve a base commit: none of ${BASE_ENV.join(', ')} or --base is set and \`git merge-base HEAD ${baseRef}\` failed. Fetch ${baseRef}, set "baseRef" in the kit config, or pass --base=<sha>.`, 2);
  }
  return { sha, source: `merge-base HEAD ${baseRef}` };
}
