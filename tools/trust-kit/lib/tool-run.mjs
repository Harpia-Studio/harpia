/**
 * tool-run.mjs: how adapters and kit scripts run external tools.
 *
 * Contract:
 *   - No shell, ever: the command is an executable plus an argument array (Windows `.cmd` shims and quoting
 *     rules are not our problem, and a file name can never become a command). Node tools run through
 *     `process.execPath` (`runNode`), never through `node_modules/.bin/*`.
 *   - `runTool` returns `{ status, stdout, stderr }` for ANY exit code; the caller decides which codes mean
 *     "findings" (usually 1) and which mean "tool failed". Everything that is not an exit code throws a
 *     KitError(2): the executable is missing, the process was killed, the timeout expired, the output buffer
 *     overflowed. A crashed tool is never read as a clean result.
 *   - `chunkArgs` splits a long file list so one command line stays under the Windows limit (about 32k chars).
 *   - `parseJsonOutput` turns empty or non-JSON output into a KitError(2) quoting the start of the output.
 */
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { KitError } from './cli.mjs';

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_COMMAND_CHARS = 24000;
const MAX_BUFFER = 512 * 1024 * 1024;

const describe = (file, args) => [file, ...args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ').slice(0, 400);

/**
 * @param {string} file executable
 * @param {string[]} args
 * @param {{cwd?: string, env?: Record<string,string|undefined>, timeoutMs?: number, input?: string, label?: string}} [options]
 * @returns {{status: number, stdout: string, stderr: string}}
 */
export function runTool(file, args = [], { cwd = process.cwd(), env, timeoutMs = DEFAULT_TIMEOUT_MS, input, label } = {}) {
  const result = spawnSync(file, args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    shell: false,
  });
  const name = label ?? file;
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new KitError(`trust-kit: cannot run "${name}": executable not found (cwd ${cwd}). Install it or fix the path in the kit config; a missing tool is never read as clean.`, 2);
    }
    if (result.error.code === 'ETIMEDOUT') {
      throw new KitError(`trust-kit: "${name}" timed out after ${Math.round(timeoutMs / 1000)}s: ${describe(file, args)}`, 2);
    }
    throw new KitError(`trust-kit: "${name}" failed to run: ${result.error.message}`, 2);
  }
  if (result.status === null) {
    throw new KitError(`trust-kit: "${name}" was killed by ${result.signal ?? 'a signal'}: ${describe(file, args)}`, 2);
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Runs a Node script through the current Node binary. Same contract as `runTool`. */
export const runNode = (script, args = [], options = {}) => runTool(process.execPath, [script, ...args], { label: options.label ?? script, ...options });

/**
 * Splits `items` into groups whose joined length stays under `maxChars`.
 * @param {string[]} items
 * @param {{maxChars?: number, fixedChars?: number}} [options] `fixedChars`: room used by the rest of the command line
 * @returns {string[][]}
 */
export function chunkArgs(items, { maxChars = MAX_COMMAND_CHARS, fixedChars = 0 } = {}) {
  const budget = Math.max(1000, maxChars - fixedChars);
  const groups = [];
  let current = [];
  let size = 0;
  for (const item of items) {
    const cost = item.length + 3;
    if (current.length > 0 && size + cost > budget) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += cost;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * Parses JSON tool output; anything else is a tool error (exit 2).
 * @param {string} text stdout
 * @param {string} tool name used in the message
 */
export function parseJsonOutput(text, tool) {
  const trimmed = text.trim();
  if (trimmed === '') throw new KitError(`trust-kit: ${tool} printed nothing on stdout; an empty report is never read as clean. Run the tool by hand and check its output format.`, 2);
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new KitError(`trust-kit: ${tool} output is not valid JSON (${error.message}): ${trimmed.slice(0, 200)}`, 2);
  }
}
