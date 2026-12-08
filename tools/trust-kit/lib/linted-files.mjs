/**
 * linted-files.mjs: which files the gate lints in whole-repo mode.
 *
 * Contract: `lintedFiles(config)` returns the sorted, de-duplicated, repo-relative (forward slash) files under
 * `config.roots` that pass `isLintedFile`. A root may be a directory, a single file, or "." (the whole repo:
 * git's tracked plus untracked-not-ignored files). A configured root that does not exist exits 2 and names it,
 * because a vanished root would otherwise read as "nothing to lint, all clean". Directory walks never enter
 * `.git` or `node_modules` and never follow symlinks or junctions.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { KitError } from './cli.mjs';
import { REPO_ROOT, isLintedFile } from './config.mjs';
import { listRepoFiles, normalizePath } from './git.mjs';

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

function walk(base, relative, output) {
  for (const entry of readdirSync(path.join(base, relative), { withFileTypes: true })) {
    const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(base, child, output);
    } else if (entry.isFile()) {
      output.push(child);
    }
  }
}

/**
 * @param {object} config loaded kit config
 * @param {string} [tool] name used in the missing-root message
 * @returns {string[]}
 */
export function lintedFiles(config, tool = 'trust-ratchet') {
  const files = [];
  for (const root of config.roots) {
    if (root === REPO_ROOT) {
      files.push(...listRepoFiles(config.cwd).filter((file) => existsSync(path.resolve(config.cwd, file))));
      continue;
    }
    const full = path.resolve(config.cwd, root);
    if (!existsSync(full)) {
      throw new KitError(`${tool}: configured root "${root}" does not exist (cwd ${config.cwd}). Fix "roots" in ${config.configFile} or restore the path; a missing root is never read as clean.`, 2);
    }
    if (statSync(full).isFile()) {
      files.push(root);
    } else {
      const found = [];
      walk(full, '', found);
      files.push(...found.map((file) => normalizePath(`${root}/${file}`)));
    }
  }
  return [...new Set(files)].filter((file) => isLintedFile(config, file)).sort();
}

/**
 * Whole-repo variant: like `lintedFiles`, but an empty result exits 2. A gate that checks nothing would read as
 * clean, so a vanished extension or an over-broad exclusion is a setup error, not a pass.
 * @param {object} config loaded kit config
 * @param {string} [tool] name used in messages
 * @returns {string[]}
 */
export function wholeRepoFiles(config, tool = 'trust-ratchet') {
  const files = lintedFiles(config, tool);
  if (files.length === 0) {
    throw new KitError(`${tool}: no files to lint under roots ${JSON.stringify(config.roots)} with extensions ${JSON.stringify(config.extensions)} in ${config.cwd}. A gate that checks nothing would read as clean; fix "roots", "extensions" or "excludeContains" in ${config.configFile}.`, 2);
  }
  return files;
}
