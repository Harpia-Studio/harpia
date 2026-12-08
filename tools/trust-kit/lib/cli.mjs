/**
 * cli.mjs: argument parsing and exit handling shared by every kit script.
 *
 * Contract:
 *   - Options are `--name=value` or `--name value`; booleans are bare `--name`.
 *   - An unknown option or a missing value is a setup error (exit 2), never ignored.
 *   - Scripts export `main(argv, cwd)` returning an exit code and run it through `runCli` when
 *     invoked directly. `KitError` carries an exit code (default 2) and a message that is printed once.
 *   - `runCli` sets `process.exitCode` instead of calling `process.exit`, so piped output is flushed.
 *   - Exit codes: 0 pass, 1 policy failure, 2 setup or tool error (never read as clean).
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** An error that ends the run with a message and an exit code. */
export class KitError extends Error {
  /**
   * @param {string} message text printed to stderr
   * @param {number} [code] exit code, 2 (setup or tool error) unless a policy failure needs 1
   */
  constructor(message, code = 2) {
    super(message);
    this.name = 'KitError';
    this.code = code;
  }
}

/** Throws a KitError prefixed with the tool name: `fail('trust-ratchet', 'root "src" does not exist')`. */
export function fail(tool, message, code = 2) {
  throw new KitError(`${tool}: ${message}`, code);
}

/**
 * Parses argv against a spec.
 * @param {string[]} argv arguments after the script name
 * @param {{tool: string, values?: string[], lists?: string[], flags?: string[], positional?: boolean}} spec
 *   `values`: options taking one value (last wins); `lists`: options that repeat; `flags`: booleans.
 * @returns {{values: Record<string,string>, lists: Record<string,string[]>, flags: Record<string,boolean>, rest: string[]}}
 */
export function parseArgs(argv, spec) {
  const values = {};
  const lists = Object.fromEntries((spec.lists ?? []).map((name) => [name, []]));
  const flags = Object.fromEntries((spec.flags ?? []).map((name) => [name, false]));
  const rest = [];
  const known = [...(spec.values ?? []), ...(spec.lists ?? []), ...(spec.flags ?? [])];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      if (!spec.positional) fail(spec.tool, `unexpected argument "${arg}" (try --help)`);
      rest.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    if (!known.includes(name)) fail(spec.tool, `unknown option "--${name}" (try --help)`);
    if (name in flags) {
      if (equals !== -1) fail(spec.tool, `"--${name}" takes no value`);
      flags[name] = true;
      continue;
    }
    let value;
    if (equals !== -1) value = arg.slice(equals + 1);
    else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) value = argv[++index];
    if (value === undefined || value === '') fail(spec.tool, `"--${name}" needs a value`);
    if (name in lists) lists[name].push(value);
    else values[name] = value;
  }
  return { values, lists, flags, rest };
}

/**
 * Runs `main` and converts its outcome to the process exit code.
 * @param {string} tool name used in unexpected-error messages
 * @param {() => Promise<number|void>} main resolves to an exit code (default 0)
 */
export async function runCli(tool, main) {
  try {
    process.exitCode = (await main()) ?? 0;
  } catch (error) {
    if (error instanceof KitError) {
      console.error(error.message);
      process.exitCode = error.code;
    } else {
      console.error(`${tool}: unexpected error: ${error?.stack ?? error}`);
      process.exitCode = 2;
    }
  }
}

const real = (file) => {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

/** True when the module at `metaUrl` is the script node was started with (junction and symlink safe). */
export function isMain(metaUrl) {
  return Boolean(process.argv[1]) && real(fileURLToPath(metaUrl)) === real(process.argv[1]);
}
