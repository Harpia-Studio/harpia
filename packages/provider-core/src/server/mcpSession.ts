// oxlint-disable effecttsgo/node-builtin-import -- synchronous runtime shim helper usable outside Effect services
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ResolvedMcpServer,
  ThreadId,
} from "@harpia/contracts";
import type * as Effect from "effect/Effect";

const AGENT_CLI_ENV_PREFIX = "HARPIA_AGENT_";
export const AGENT_CLI_ENDPOINT_ENV = "HARPIA_AGENT_ENDPOINT";
export const AGENT_CLI_TOKEN_ENV = "HARPIA_AGENT_TOKEN";
export const AGENT_SESSION_ENV = "HARPIA_AGENT_SESSION";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "harpia-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "harpia-direct-tools";
export const CODEX_DIRECT_ONLY_HARPIA_TOOLS = ["harpia_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_HARPIA_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_HARPIA_TOOLS,
);

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

export interface SlashOnlySkillDescriptor {
  readonly name: string;
  readonly path?: string;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `harpia` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Skills hidden from passive model context but invocable on demand via slash or `$name`, sorted by name. */
  readonly slashOnlySkills?: ReadonlyArray<SlashOnlySkillDescriptor>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * True when Harpia's `/mcp` ExternalMcpHub serves `servers` on demand via `tool_search` and
   * `tool_call`, so `deferred-proxy` providers skip injecting them directly into agent configs.
   */
  readonly hubProxied?: boolean;
  /**
   * Changes whenever `servers`, `disabledSkills`, `slashOnlySkills`, or
   * `disabledAgentMcpServers` do, without exposing a secret. Adapters compare
   * it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly agentCliAuthorizationHeader?: string | undefined;
  readonly agentCliShimDir?: string | undefined;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  readonly mcpProject?:
    | { readonly id: ProjectId; readonly servers: ReadonlySet<string> }
    | undefined;
  /**
   * Labs MCP gateway: whether Harpia must sign this routed server in again before it can serve it.
   * Only then should Settings offer sign-in for a failed startup.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}

function isInheritedAgentCliEnvKey(key: string): boolean {
  const normalized = key.toUpperCase();
  return (
    normalized.startsWith(AGENT_CLI_ENV_PREFIX) ||
    normalized === AGENT_SESSION_ENV ||
    normalized.startsWith("HARPIA_ACP_MCP_") ||
    normalized === "HARPIA_THREAD_ID"
  );
}

export function stripInheritedAgentCliEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (isInheritedAgentCliEnvKey(key)) continue;
    result[key] = value;
  }
  return result;
}

export function prependPathDir(
  env: NodeJS.ProcessEnv,
  dir: string,
  platform?: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const isWindows =
    platform === "win32" ||
    (platform === undefined && env.Path !== undefined && env.PATH === undefined);
  const separator = isWindows ? ";" : ":";
  const pathKey = isWindows
    ? (Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH")
    : "PATH";
  const current = env[pathKey];
  if (current) {
    const entries = current.split(separator);
    if (entries[0] === dir) return env;
    return { ...env, [pathKey]: `${dir}${separator}${current}` };
  }
  return { ...env, [pathKey]: dir };
}

export const VAULT_CLI_SHIM_MARKER = "HARPIA-VAULT-CLI-SHIM-V1";

const SAFE_VAULT_SHIM_BINARY_RE = /^[a-zA-Z0-9._-]+$/;

// Never intercept Harpia's own CLI or core shell/runtime/SCM binaries.
const RESERVED_VAULT_SHIM_BINARIES: ReadonlySet<string> = new Set([
  "harpia-agent",
  "harpia",
  "harpia",
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "vp",
  "vpr",
  "git",
  "ssh",
  "sudo",
  "env",
  "python",
  "python3",
  "cat",
  "ls",
  "rm",
  "cp",
  "mv",
  "mkdir",
  "sed",
  "awk",
  "grep",
  "rg",
  "find",
  "curl",
  "wget",
]);

function normalizeVaultShimBinaryName(rawBinary: string): string | null {
  const trimmed = rawBinary.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return null;
  if (!SAFE_VAULT_SHIM_BINARY_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  const withoutWinExt = lower.replace(/\.(?:exe|cmd|bat)$/, "");
  if (withoutWinExt.length === 0) return null;
  if (RESERVED_VAULT_SHIM_BINARIES.has(lower) || RESERVED_VAULT_SHIM_BINARIES.has(withoutWinExt)) {
    return null;
  }
  return trimmed;
}

function isWindowsPathEnv(env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): boolean {
  return (
    platform === "win32" ||
    (platform === undefined &&
      (NodePath.sep === "\\" ||
        (env.PATH === undefined &&
          Object.keys(env).some((key) => /^path$/i.test(key) && env[key] !== undefined))))
  );
}

function listPathEnvKeys(env: NodeJS.ProcessEnv, isWindows: boolean): ReadonlyArray<string> {
  return Object.keys(env).filter((key) => (isWindows ? /^path$/i.test(key) : key === "PATH"));
}

function normalizePathEntryForComparison(value: string, isWindows: boolean): string {
  let trimmed = value.trim();
  if (isWindows && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (isWindows) {
    trimmed = trimmed.replaceAll("/", "\\");
  }
  const stripped = trimmed.replace(/[/\\]+$/, "");
  const normalized = stripped.length > 0 ? stripped : trimmed;
  return isWindows ? normalized.toLowerCase() : normalized;
}

function resolveRealPathForComparison(value: string, isWindows: boolean): string | null {
  let candidate = value.trim();
  if (isWindows && candidate.length >= 2 && candidate.startsWith('"') && candidate.endsWith('"')) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (candidate.length === 0) return null;
  try {
    return normalizePathEntryForComparison(NodeFS.realpathSync(candidate), isWindows);
  } catch {
    return null;
  }
}

export function stripPathDir(
  env: NodeJS.ProcessEnv,
  dir: string,
  platform?: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const isWindows = isWindowsPathEnv(env, platform);
  const pathKeys = listPathEnvKeys(env, isWindows);
  if (pathKeys.length === 0) return env;
  const targetNormalized = normalizePathEntryForComparison(dir, isWindows);
  if (targetNormalized.length === 0) return env;
  const targetReal = resolveRealPathForComparison(dir, isWindows);
  const separator = isWindows ? ";" : ":";
  let next: NodeJS.ProcessEnv | null = null;
  for (const pathKey of pathKeys) {
    const current = env[pathKey];
    if (typeof current !== "string" || current.length === 0) continue;
    const filtered = current.split(separator).filter((entry) => {
      if (normalizePathEntryForComparison(entry, isWindows) === targetNormalized) {
        return false;
      }
      if (targetReal !== null) {
        const entryReal = resolveRealPathForComparison(entry, isWindows);
        if (entryReal !== null && entryReal === targetReal) {
          return false;
        }
      }
      return true;
    });
    const updated = filtered.join(separator);
    if (updated !== current) {
      next ??= { ...env };
      next[pathKey] = updated;
    }
  }
  return next ?? env;
}

export function stripAgentCliShimDirs(
  env: NodeJS.ProcessEnv,
  shimDir?: string | undefined,
  platform?: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const isWindows = isWindowsPathEnv(env, platform);
  const next = shimDir ? stripPathDir(env, shimDir, platform) : env;
  const pathKeys = listPathEnvKeys(next, isWindows);
  if (pathKeys.length === 0) return next;
  const separator = isWindows ? ";" : ":";
  const containsShimSegment = (normalized: string) =>
    normalized.toLowerCase().includes("agent-cli-shims");
  let mutated: NodeJS.ProcessEnv | null = null;
  for (const pathKey of pathKeys) {
    const current = next[pathKey];
    if (typeof current !== "string" || current.length === 0) continue;
    const filtered = current.split(separator).filter((entry) => {
      const normalized = normalizePathEntryForComparison(entry, isWindows);
      if (containsShimSegment(normalized)) return false;
      const real = resolveRealPathForComparison(entry, isWindows);
      if (real !== null && containsShimSegment(real)) return false;
      return true;
    });
    const updated = filtered.join(separator);
    if (updated !== current) {
      mutated ??= { ...next };
      mutated[pathKey] = updated;
    }
  }
  return mutated ?? next;
}

function resolveAgentCliShimDir(input: {
  readonly nodePath: string;
  readonly entrypoint?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly baseDir?: string | undefined;
}): string {
  const platform = input.platform ?? (NodePath.sep === "\\" ? "win32" : "linux");
  const baseDir = input.baseDir ?? NodePath.join(NodeOS.tmpdir(), "harpia-agent-cli-shims");
  const digest = NodeCrypto.createHash("sha256")
    .update(`${platform}\0${input.nodePath}\0${input.entrypoint ?? ""}`)
    .digest("hex")
    .slice(0, 16);
  return NodePath.join(baseDir, digest);
}

const quotePosixShell = (value: string): string => `'${value.replaceAll("'", "'\"'\"'")}'`;

export function ensureAgentCliShimDir(input: {
  readonly nodePath: string;
  readonly entrypoint?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly baseDir?: string | undefined;
}): string {
  const platform = input.platform ?? (NodePath.sep === "\\" ? "win32" : "linux");
  const shimDir = resolveAgentCliShimDir(input);
  NodeFS.mkdirSync(shimDir, { recursive: true });

  if (platform === "win32") {
    const commandLine =
      input.entrypoint === undefined
        ? `"${input.nodePath}" agent %*`
        : `"${input.nodePath}" "${input.entrypoint}" agent %*`;
    const script = `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n${commandLine}\r\n`;
    const scriptPath = NodePath.join(shimDir, "harpia-agent.cmd");
    if (!NodeFS.existsSync(scriptPath) || NodeFS.readFileSync(scriptPath, "utf8") !== script) {
      NodeFS.writeFileSync(scriptPath, script, "utf8");
    }
    return shimDir;
  }

  const commandLine =
    input.entrypoint === undefined
      ? `ELECTRON_RUN_AS_NODE=1 exec ${quotePosixShell(input.nodePath)} agent "$@"`
      : `ELECTRON_RUN_AS_NODE=1 exec ${quotePosixShell(input.nodePath)} ${quotePosixShell(input.entrypoint)} agent "$@"`;
  const script = `#!/bin/sh\n${commandLine}\n`;
  const scriptPath = NodePath.join(shimDir, "harpia-agent");
  if (!NodeFS.existsSync(scriptPath) || NodeFS.readFileSync(scriptPath, "utf8") !== script) {
    NodeFS.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o755 });
  }
  NodeFS.chmodSync(scriptPath, 0o755);
  return shimDir;
}

export function syncVaultCliShims(input: {
  readonly shimDir: string;
  readonly binaries: ReadonlyArray<string>;
  readonly platform?: NodeJS.Platform | undefined;
}): ReadonlyArray<string> {
  const platform = input.platform ?? (NodePath.sep === "\\" ? "win32" : "linux");
  NodeFS.mkdirSync(input.shimDir, { recursive: true });

  const desiredFilenames = new Map<
    string,
    { readonly filename: string; readonly binary: string }
  >();
  for (const rawBinary of input.binaries) {
    const binary = normalizeVaultShimBinaryName(rawBinary);
    if (binary === null) continue;
    const stem = platform === "win32" ? binary.replace(/\.(?:exe|cmd|bat)$/i, "") : binary;
    const filename = platform === "win32" ? `${stem}.cmd` : binary;
    const key = platform === "win32" ? filename.toLowerCase() : filename;
    if (!desiredFilenames.has(key)) {
      desiredFilenames.set(key, { filename, binary });
    }
  }

  for (const { filename, binary } of desiredFilenames.values()) {
    if (platform === "win32") {
      const script = [
        "@echo off",
        "setlocal EnableExtensions DisableDelayedExpansion",
        `REM ${VAULT_CLI_SHIM_MARKER}`,
        'set "_HARPIA_SHIM_DIR=%~dp0"',
        'if "%_HARPIA_SHIM_DIR:~-1%"=="\\" set "_HARPIA_SHIM_DIR=%_HARPIA_SHIM_DIR:~0,-1%"',
        `call "%~dp0harpia-agent.cmd" vault-shim --binary "${binary}" --shim-dir "%_HARPIA_SHIM_DIR%" -- %*`,
        "exit /b %ERRORLEVEL%",
        "",
      ].join("\r\n");
      const scriptPath = NodePath.join(input.shimDir, filename);
      if (!NodeFS.existsSync(scriptPath) || NodeFS.readFileSync(scriptPath, "utf8") !== script) {
        NodeFS.writeFileSync(scriptPath, script, "utf8");
      }
    } else {
      const script = [
        "#!/bin/sh",
        `# ${VAULT_CLI_SHIM_MARKER}`,
        '_harpia_shim_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
        `exec "$_harpia_shim_dir/harpia-agent" vault-shim --binary ${quotePosixShell(binary)} --shim-dir "$_harpia_shim_dir" -- "$@"`,
        "",
      ].join("\n");
      const scriptPath = NodePath.join(input.shimDir, filename);
      if (!NodeFS.existsSync(scriptPath) || NodeFS.readFileSync(scriptPath, "utf8") !== script) {
        NodeFS.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o755 });
      }
      NodeFS.chmodSync(scriptPath, 0o755);
    }
  }

  // Remove stale Vault CLI shims without touching harpia-agent or unrelated files.
  for (const entry of NodeFS.readdirSync(input.shimDir)) {
    const key = platform === "win32" ? entry.toLowerCase() : entry;
    if (desiredFilenames.has(key)) continue;
    const fullPath = NodePath.join(input.shimDir, entry);
    try {
      if (!NodeFS.statSync(fullPath).isFile()) continue;
      const content = NodeFS.readFileSync(fullPath, "utf8");
      if (content.includes(VAULT_CLI_SHIM_MARKER)) {
        NodeFS.rmSync(fullPath, { force: true });
      }
    } catch {
      // Best-effort cleanup of stale shims.
    }
  }

  return Array.from(desiredFilenames.values(), (entry) => entry.binary).toSorted((a, b) =>
    a.localeCompare(b),
  );
}

export function withAgentCliEnvironment(
  base: NodeJS.ProcessEnv,
  config:
    | Pick<
        McpProviderSessionConfig,
        "endpoint" | "authorizationHeader" | "agentCliAuthorizationHeader" | "agentCliShimDir"
      >
    | undefined,
  options?: {
    readonly shimDir?: string | undefined;
    readonly platform?: NodeJS.Platform | undefined;
  },
): NodeJS.ProcessEnv {
  let result = stripInheritedAgentCliEnv(base);
  const token = config?.agentCliAuthorizationHeader ?? config?.authorizationHeader;
  const endpoint = config?.endpoint;
  if (endpoint && token) {
    result = {
      ...result,
      [AGENT_CLI_ENDPOINT_ENV]: endpoint,
      [AGENT_CLI_TOKEN_ENV]: token,
    };
  }
  const shimDir = options?.shimDir ?? config?.agentCliShimDir;
  if (shimDir) {
    result = prependPathDir(result, shimDir, options?.platform);
  }
  return result;
}
