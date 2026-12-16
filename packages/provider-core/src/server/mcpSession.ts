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
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";
export const CODEX_DIRECT_ONLY_T3_TOOLS = ["harpia_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_T3_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_T3_TOOLS,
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
   * Labs MCP gateway: whether T3 must sign this routed server in again before it can serve it.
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
    normalized.startsWith("T3_ACP_MCP_") ||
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

const quotePosixShell = (value: string): string => `'${value.replaceAll("'", "'\"'\"'")}'`;

export function ensureAgentCliShimDir(input: {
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
  const shimDir = NodePath.join(baseDir, digest);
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
