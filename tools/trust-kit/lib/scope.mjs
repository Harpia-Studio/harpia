/**
 * scope.mjs: frozen-scope matching for `ratchet --freeze-scope` and the guard's `frozenScopes` check.
 *
 * Contract:
 *   - A scope without `*` is a path PREFIX ("test/"). A scope with `*` is a GLOB over the whole
 *     repo-relative path: `**` crosses folders, `**` + `/` also matches zero folders, `*` stays in one folder.
 *     Every other character is matched literally (regex specials are escaped).
 *   - Scopes and paths are normalized first (backslashes to slashes, leading "./" removed).
 *   - `isCatchAllScope` is true for anything that would freeze (nearly) the whole repo: "", ".", "./", "/",
 *     any scope made only of `*`, `.` and `/`, and any scope that matches every probe path. A catch-all is
 *     never a scoped widening.
 */
const REGEX_SPECIALS = /[.+?^${}()|[\]\\]/g;

const PROBE_PATHS = ['a.ts', 'a/b.ts', 'src/app/x.ts', 'docs/readme.md', 'x.json', 'deep/er/a/b/c.py'];

/** Backslashes to slashes, leading "./" and surrounding blanks removed. */
export const normalizeScope = (scope) => scope.trim().replaceAll('\\', '/').replace(/^(\.\/)+/, '').replace(/^\.$/, '');

/** Whether the repo-relative `file` falls under `scope` (prefix, or glob when it contains `*`). */
export function matchesScope(file, scope) {
  const normalized = normalizeScope(scope);
  const target = file.replaceAll('\\', '/').replace(/^(\.\/)+/, '');
  if (!normalized.includes('*')) return target.startsWith(normalized);
  const pattern = normalized
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(REGEX_SPECIALS, '\\$&');
    })
    .join('');
  return new RegExp(`^${pattern}$`).test(target);
}

/** Whether `file` falls under any of `scopes`. */
export const inAnyScope = (file, scopes) => scopes.some((scope) => matchesScope(file, scope));

/** True for a scope that is not a real scoped widening (empty, root, all-wildcard, or matches every probe path). */
export function isCatchAllScope(scope) {
  if (typeof scope !== 'string') return true;
  const normalized = normalizeScope(scope);
  if (/^[*./\s]*$/.test(normalized)) return true;
  return PROBE_PATHS.every((probe) => matchesScope(probe, normalized));
}
