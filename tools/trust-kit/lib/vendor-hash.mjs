/**
 * vendor-hash.mjs: the content hash of a vendored kit directory.
 *
 * Contract:
 *   - sha256 over the files sorted by path (code-unit order, forward slashes), as the byte sequence
 *     `path NUL content NUL` per file. The FILE SET is part of the hash, so adding, removing or renaming a file
 *     changes it.
 *   - Content is CRLF-normalized to LF before hashing, so a Windows checkout with CRLF endings hashes like a
 *     Linux one.
 *   - `hashDir(dir, { exclude })` skips relative paths listed in `exclude` (VERSION.json hashes everything but
 *     itself). Symbolic links are not followed: a link inside a kit is an error, never a silent skip.
 *   - `hashEntries` is the pure core (sync.mjs uses it for files read from a git tag).
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { KitError } from './cli.mjs';

/** Name of the version file written next to a vendored kit; excluded from its own hash. */
export const VERSION_FILE = 'VERSION.json';

const normalizeNewlines = (buffer) => Buffer.from(buffer.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * @param {{path: string, content: Buffer}[]} entries relative forward-slash paths and raw bytes
 * @returns {string} sha256 hex
 */
export function hashEntries(entries) {
  const hash = createHash('sha256');
  for (const entry of [...entries].sort(byPath)) {
    hash.update(Buffer.from(entry.path, 'utf8'));
    hash.update(Buffer.from([0]));
    hash.update(normalizeNewlines(entry.content));
    hash.update(Buffer.from([0]));
  }
  return hash.digest('hex');
}

/**
 * Every file under `dir` as `{ path, content }`, sorted by path.
 * @param {string} dir
 * @param {{exclude?: string[]}} [options] relative paths to skip
 */
export function readDirEntries(dir, { exclude = [] } = {}) {
  const skipped = new Set(exclude);
  const entries = [];
  const walk = (relative) => {
    for (const item of readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = relative === '' ? item.name : `${relative}/${item.name}`;
      const full = path.join(dir, child);
      if (lstatSync(full).isSymbolicLink()) throw new KitError(`vendor-hash: ${child} is a symbolic link; a vendored kit holds regular files only`, 2);
      if (item.isDirectory()) walk(child);
      else if (item.isFile() && !skipped.has(child)) entries.push({ path: child, content: readFileSync(full) });
    }
  };
  walk('');
  return entries.sort(byPath);
}

/**
 * @param {string} dir kit directory
 * @param {{exclude?: string[]}} [options]
 * @returns {string} sha256 hex of the directory
 */
export function hashDir(dir, options = {}) {
  return hashEntries(readDirEntries(dir, options));
}
