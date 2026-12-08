/**
 * disable-directive.mjs: the suppression comments every adapter counts as violations.
 *
 * Contract:
 *   - A suppression comment is an escape hatch: it hides a hit the ratchet would otherwise count. The ratchet
 *     closes the hatch by turning each one into a `disable-directive` violation, so adding one is a regression
 *     and removing one is an improvement. No prose rule "do not disable rules" is needed.
 *   - `DIRECTIVE_PATTERNS` holds one regex per tool family. `findDirectives(text, pattern)` returns one entry per
 *     match with a 1-based line and column; `directiveDiagnostics` wraps them as adapter diagnostics.
 *   - The scan is textual (a string literal that spells a directive also counts): a false positive is cheap to
 *     fix, a missed escape hatch is not.
 *   - `unused-disable-directive` is NOT produced here: only the linter knows a directive was dead, so each
 *     adapter maps the linter's own report to that pseudo-rule.
 */
export const DISABLE_RULE = 'disable-directive';

/** Regexes (no `g` flag) for the suppression comments of each tool family. */
export const DIRECTIVE_PATTERNS = {
  // eslint-disable*, ESLint inline configuration comments ("/* eslint rule: off */" turns a rule off without the word
  // "disable"), and the ignore comments of the other linters that JS and TS code commonly carries.
  js: /\b(?:eslint|oxlint)-disable(?:-next-line|-line)?\b|\/\*\s*eslint\s+[@\w/-]+\s*:|\b(?:biome-ignore|deno-lint-ignore)\b|@ts-nocheck\b|\bNOSONAR\b/,
  stylelint: /\bstylelint-disable(?:-next-line|-line)?\b/,
  terraform: /(?:#|\/\/)\s*(?:trivy:ignore|tfsec:ignore|tflint-ignore(?:-file)?|checkov:skip|nosemgrep)\b/,
  python: /#\s*(?:noqa|nosec|nosemgrep|type:\s*ignore|pylint:\s*disable)\b/,
  go: /\/\/\s*(?:nolint|lint:ignore|lint:file-ignore)\b/,
  ruby: /#\s*rubocop:disable\b/,
  csharp: /#pragma\s+warning\s+disable\b/,
  java: /@SuppressWarnings\b/,
  rust: /#!?\[allow\(/,
};

/**
 * @param {string} text file content
 * @param {RegExp} pattern a regex; a `g` flag is added when missing
 * @returns {{line: number, column: number, match: string}[]}
 */
export function findDirectives(text, pattern) {
  const regex = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  const found = [];
  text.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(regex)) {
      if (match[0] === '') continue;
      found.push({ line: index + 1, column: match.index + 1, match: match[0] });
    }
  });
  return found;
}

/**
 * Adapter diagnostics, one `disable-directive` per suppression comment found in `text`.
 * @param {string} file repo-relative path
 * @param {string} text file content
 * @param {RegExp} pattern
 */
export function directiveDiagnostics(file, text, pattern) {
  return findDirectives(text, pattern).map(({ line, column, match }) => ({
    file,
    rule: DISABLE_RULE,
    message: `suppression comment "${match}": a disabled rule hides violations the baseline cannot see`,
    help: 'Remove the comment and fix the code the rule points at. Each suppression counts as a violation, so adding one fails the gate.',
    line,
    column,
  }));
}
