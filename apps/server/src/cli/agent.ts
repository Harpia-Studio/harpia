// oxlint-disable effecttsgo/node-builtin-import -- vault-shim passthrough spawns the real binary directly when no Vault profile matches in scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { stripAgentCliShimDirs } from "@harpia/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  AcpMcpBridgeError,
  mcpToolSession,
  type McpToolSession,
} from "../mcp/AcpMcpStdioBridge.ts";

export type AgentTokenSource = "HARPIA_AGENT_TOKEN" | "HARPIA_ACP_MCP_AUTHORIZATION";

export interface ResolvedAgentAuth {
  readonly endpoint: string;
  readonly authorization: string;
  readonly tokenSource: AgentTokenSource;
}

export interface AgentCliRuntime {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly readStdin?: () => Promise<string>;
  readonly stdout?: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly withSession?: <A, E>(
    auth: ResolvedAgentAuth,
    use: (session: McpToolSession) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | AcpMcpBridgeError>;
  readonly passthrough?: (input: {
    readonly binary: string;
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<number>;
}

const SPOOFING_FLAGS: ReadonlySet<string> = new Set([
  "--from-thread",
  "--from-thread-id",
  "--sender-thread",
  "--sender-thread-id",
  "--sender",
  "--sender-metadata",
]);

const KNOWN_DRIVER_KINDS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "kiro",
  "fx",
  "acp",
  "replay",
]);

const THREAD_VIEWS: ReadonlySet<string> = new Set(["messages", "activity"]);
const SEND_MODES: ReadonlySet<string> = new Set(["auto", "queue", "steer", "restart"]);
const DELEGATE_ROLES: ReadonlySet<string> = new Set([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "general",
]);
const DELEGATE_ISOLATIONS: ReadonlySet<string> = new Set(["shared", "worktree"]);

const DERIVED_TITLE_MAX_CHARS = 80;

const USAGE_TEXT = [
  "Usage: harpia-agent <command> [options]  (or: harpia agent <command> [options])",
  "",
  "Commands:",
  "  whoami [--environment <id>]",
  "  sessions list [--project <id> | --all-projects] [--status <status>] [--title <text>] [--query <text>] [--limit <n>] [--include-subagents] [--environment <id>]",
  "  sessions read <threadId> [--limit <n>] [--view messages|activity] [--environment <id>]",
  "  sessions send <threadId> <message|-> [--mode auto|queue|steer|restart] [--wait] [--timeout <sec>] [--environment <id>]",
  "  sessions wait <threadId> [--timeout <sec>] [--environment <id>]",
  "  sessions launch --project <id> <prompt|-> [--title <title>] [--provider <id>] [--model <id>] [--worktree <branch>] [--environment <id>]",
  "  models [--environment <id>] [--search <text>] [--refresh]",
  "  delegate <task|-> [--provider <driverOrInstanceId>] [--model <id>] [--role <role>] [--title <title>] [--isolation shared|worktree] [--wait] [--timeout <sec>] [--environment <id>]",
  "  task status <taskId>",
  "  task cancel <taskId> [--reason <text>]",
  "  raw <toolName> [json|-]",
  "",
  "Global options:",
  "  --pretty          Pretty-print JSON output (compact JSON is default)",
  "  --json            Output JSON (default)",
  "  -h, --help        Show this help",
  "",
  "Auth env: HARPIA_AGENT_ENDPOINT + HARPIA_AGENT_TOKEN (fallback: HARPIA_ACP_MCP_ENDPOINT + HARPIA_ACP_MCP_AUTHORIZATION).",
].join("\n");

class AgentUsageError extends Schema.TaggedError<AgentUsageError>()("AgentUsageError", {
  message: Schema.String,
}) {}

class AgentToolError extends Schema.TaggedError<AgentToolError>()("AgentToolError", {
  message: Schema.String,
}) {}

const isAgentToolError = Schema.is(AgentToolError);

function trimNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeBearerToken(token: string): string {
  return /^bearer\s+/i.test(token) ? token : `Bearer ${token}`;
}

export function resolveAgentAuth(
  env: Readonly<Record<string, string | undefined>>,
): ResolvedAgentAuth | { readonly error: string } {
  const agentEndpoint = trimNonEmpty(env.HARPIA_AGENT_ENDPOINT);
  const agentToken = trimNonEmpty(env.HARPIA_AGENT_TOKEN);
  const acpEndpoint = trimNonEmpty(env.HARPIA_ACP_MCP_ENDPOINT);
  const acpToken = trimNonEmpty(env.HARPIA_ACP_MCP_AUTHORIZATION);

  const endpoint = agentEndpoint ?? acpEndpoint;
  if (agentToken !== undefined) {
    if (endpoint === undefined) {
      return {
        error:
          "harpia-agent requires HARPIA_AGENT_ENDPOINT and HARPIA_AGENT_TOKEN (or HARPIA_ACP_MCP_ENDPOINT and HARPIA_ACP_MCP_AUTHORIZATION).",
      };
    }
    return {
      endpoint,
      authorization: normalizeBearerToken(agentToken),
      tokenSource: "HARPIA_AGENT_TOKEN",
    };
  }
  if (acpToken !== undefined && endpoint !== undefined) {
    return {
      endpoint,
      authorization: normalizeBearerToken(acpToken),
      tokenSource: "HARPIA_ACP_MCP_AUTHORIZATION",
    };
  }
  return {
    error:
      "harpia-agent requires HARPIA_AGENT_ENDPOINT and HARPIA_AGENT_TOKEN (or HARPIA_ACP_MCP_ENDPOINT and HARPIA_ACP_MCP_AUTHORIZATION).",
  };
}

function findSpoofingFlag(args: ReadonlyArray<string>): string | undefined {
  for (const arg of args) {
    if (arg === "--") break;
    const eqIndex = arg.indexOf("=");
    const flagName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    if (SPOOFING_FLAGS.has(flagName)) return flagName;
  }
  return undefined;
}

function hasHelpFlag(args: ReadonlyArray<string>): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

interface FlagSpec {
  readonly kind: "boolean" | "string" | "string-array";
}

interface ParsedArgs {
  readonly positionals: ReadonlyArray<string>;
  readonly booleans: ReadonlyMap<string, boolean>;
  readonly strings: ReadonlyMap<string, string>;
  readonly stringArrays: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly pretty: boolean;
}

function parseFlags(
  args: ReadonlyArray<string>,
  specs: Readonly<Record<string, FlagSpec>>,
): ParsedArgs {
  const positionals: Array<string> = [];
  const booleans = new Map<string, boolean>();
  const strings = new Map<string, string>();
  const stringArrays = new Map<string, Array<string>>();
  let pretty = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "--pretty") {
      pretty = true;
      continue;
    }
    if (token === "--json") {
      continue;
    }
    if (token.startsWith("--") && token.length > 2) {
      const eqIndex = token.indexOf("=");
      const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
      const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);
      const spec = specs[flag];
      if (spec === undefined) {
        throw new AgentUsageError({ message: `Unknown option: ${flag}` });
      }
      if (spec.kind === "boolean") {
        if (inlineValue !== undefined) {
          throw new AgentUsageError({ message: `Option ${flag} does not take a value.` });
        }
        booleans.set(flag, true);
        continue;
      }
      const value = inlineValue ?? args[++i];
      if (value === undefined) {
        throw new AgentUsageError({ message: `Option ${flag} requires a value.` });
      }
      if (spec.kind === "string") {
        strings.set(flag, value);
      } else {
        const list = stringArrays.get(flag) ?? [];
        list.push(value);
        stringArrays.set(flag, list);
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      throw new AgentUsageError({ message: `Unknown option: ${token}` });
    }
    positionals.push(token);
  }

  return { positionals, booleans, strings, stringArrays, pretty };
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new AgentUsageError({ message: `Option ${flag} must be a positive integer.` });
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new AgentUsageError({ message: `Option ${flag} must be a positive integer.` });
  }
  return value;
}

function parseTimeoutMs(raw: string, flag: string): number {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new AgentUsageError({ message: `Option ${flag} must be a positive number of seconds.` });
  }
  return Math.round(seconds * 1000);
}

function parseEnum(raw: string, allowed: ReadonlySet<string>, flag: string): string {
  if (!allowed.has(raw)) {
    throw new AgentUsageError({
      message: `Invalid value "${raw}" for ${flag}. Expected one of: ${[...allowed].join(", ")}.`,
    });
  }
  return raw;
}

function deriveTitleFromPrompt(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const candidate = firstLine ?? "Agent session";
  return candidate.length <= DERIVED_TITLE_MAX_CHARS
    ? candidate
    : `${candidate.slice(0, DERIVED_TITLE_MAX_CHARS - 3).trimEnd()}...`;
}

async function defaultReadStdin(): Promise<string> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveTextArg(
  raw: string | undefined,
  label: string,
  readStdin: () => Promise<string>,
): Promise<string> {
  if (raw === undefined) {
    throw new AgentUsageError({
      message: `Missing required <${label}> argument (or pass - to read stdin).`,
    });
  }
  const text = raw === "-" ? await readStdin() : raw;
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new AgentUsageError({ message: `<${label}> must not be empty.` });
  }
  return trimmed;
}

async function resolveJsonObjectArg(
  raw: string | undefined,
  readStdin: () => Promise<string>,
): Promise<Record<string, unknown>> {
  if (raw === undefined) return {};
  const jsonText = raw === "-" ? await readStdin() : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new AgentUsageError({ message: "raw arguments must be valid JSON." });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AgentUsageError({ message: "raw arguments must be a JSON object." });
  }
  return parsed as Record<string, unknown>;
}

interface CallToolResultShape {
  readonly isError?: unknown;
  readonly structuredContent?: unknown;
  readonly content?: unknown;
}

function asCallToolResult(value: unknown): CallToolResultShape | null {
  return typeof value === "object" && value !== null ? (value as CallToolResultShape) : null;
}

function extractToolErrorMessage(result: CallToolResultShape): string {
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (
        typeof part === "object" &&
        part !== null &&
        "text" in part &&
        typeof part.text === "string" &&
        part.text.trim().length > 0
      ) {
        try {
          const parsed = JSON.parse(part.text) as {
            readonly message?: unknown;
            readonly detail?: unknown;
          };
          if (typeof parsed?.detail === "string" && parsed.detail.trim().length > 0) {
            return parsed.detail.trim();
          }
          if (typeof parsed?.message === "string" && parsed.message.trim().length > 0) {
            return parsed.message.trim();
          }
        } catch {
          // Plain text error content.
        }
        return part.text.trim();
      }
    }
  }
  return "Tool call failed.";
}

function deduplicateRawToolResult(result: unknown): unknown {
  const shape = asCallToolResult(result);
  if (shape === null || shape.structuredContent === undefined || !Array.isArray(shape.content)) {
    return result;
  }
  const encoded = JSON.stringify(shape.structuredContent);
  return {
    ...shape,
    content: shape.content.filter(
      (part: unknown) =>
        !(
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          part.text === encoded
        ),
    ),
  };
}

function unwrapToolResult(raw: unknown): unknown {
  const shape = asCallToolResult(raw);
  if (shape === null) return raw;
  if (shape.isError === true) {
    throw new AgentToolError({ message: extractToolErrorMessage(shape) });
  }
  if (shape.structuredContent !== undefined) {
    return shape.structuredContent;
  }
  if (Array.isArray(shape.content) && shape.content.length === 1) {
    const first = shape.content[0];
    if (
      typeof first === "object" &&
      first !== null &&
      "type" in first &&
      first.type === "text" &&
      "text" in first &&
      typeof first.text === "string"
    ) {
      try {
        return JSON.parse(first.text);
      } catch {
        return first.text;
      }
    }
  }
  return raw;
}

function formatBridgeError(tool: string, error: AcpMcpBridgeError): string {
  const { rpcError, message } = error;
  if (rpcError?.code === -32602 && rpcError.message === `Tool '${tool}' not found`) {
    return `harpia-agent: Tool '${tool}' is not available on this session.`;
  }
  return `harpia-agent ${tool} failed: ${message.replaceAll(/\s*\n\s*/g, " ")}`;
}

function summarizeWhoami(capabilities: unknown, auth: ResolvedAgentAuth): unknown {
  const caps =
    typeof capabilities === "object" && capabilities !== null
      ? (capabilities as Record<string, unknown>)
      : {};
  const rawProviders = Array.isArray(caps.providers) ? caps.providers : [];
  const providers = rawProviders.map((entry) => {
    const provider =
      typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    const models = Array.isArray(provider.models) ? provider.models : [];
    const omittedModels = typeof provider.omittedModels === "number" ? provider.omittedModels : 0;
    return {
      providerInstanceId: provider.providerInstanceId ?? null,
      driverKind: provider.driverKind ?? null,
      displayName: provider.displayName ?? null,
      modelCount: models.length + omittedModels,
      canRunChildTask: Boolean(provider.canRunChildTask),
      canRunCrossProviderChildTask: Boolean(provider.canRunCrossProviderChildTask),
    };
  });
  return {
    threadId: typeof caps.parentThreadId === "string" ? caps.parentThreadId : null,
    endpoint: auth.endpoint,
    tokenSource: auth.tokenSource,
    inheritedProviderInstanceId: caps.inheritedProviderInstanceId ?? null,
    inheritedModel: caps.inheritedModel ?? null,
    runtimeMode: caps.runtimeMode ?? null,
    interactionMode: caps.interactionMode ?? null,
    providers,
    features: caps.features ?? null,
  };
}

interface CommandExecution {
  readonly pretty: boolean;
  readonly run: (
    session: McpToolSession,
    auth: ResolvedAgentAuth,
  ) => Effect.Effect<unknown, AgentToolError>;
}

function callStructuredTool(
  session: McpToolSession,
  tool: string,
  toolArgs: Readonly<Record<string, unknown>>,
): Effect.Effect<unknown, AgentToolError> {
  return session.call(tool, toolArgs).pipe(
    Effect.mapError((error) => new AgentToolError({ message: formatBridgeError(tool, error) })),
    Effect.flatMap((raw) =>
      Effect.try({
        try: () => unwrapToolResult(raw),
        catch: (error) =>
          isAgentToolError(error)
            ? error
            : new AgentToolError({
                message: error instanceof Error ? error.message : String(error),
              }),
      }),
    ),
  );
}

function callRawTool(
  session: McpToolSession,
  tool: string,
  toolArgs: Readonly<Record<string, unknown>>,
): Effect.Effect<unknown, AgentToolError> {
  return session.call(tool, toolArgs).pipe(
    Effect.mapError((error) => new AgentToolError({ message: formatBridgeError(tool, error) })),
    Effect.map(deduplicateRawToolResult),
  );
}

async function parseCommand(
  args: ReadonlyArray<string>,
  readStdin: () => Promise<string>,
): Promise<CommandExecution> {
  const [command, ...rest] = args;
  if (command === undefined) {
    throw new AgentUsageError({
      message: "Missing command. Run `harpia-agent --help` for usage.",
    });
  }

  if (command === "whoami") {
    const parsed = parseFlags(rest, {
      "--environment": { kind: "string" },
    });
    if (parsed.positionals.length > 0) {
      throw new AgentUsageError({
        message: `Unexpected argument for whoami: ${parsed.positionals[0]}`,
      });
    }
    const environmentId = parsed.strings.get("--environment");
    const toolArgs = environmentId === undefined ? {} : { environmentId };
    return {
      pretty: parsed.pretty,
      run: (session, auth) =>
        callStructuredTool(session, "orchestrator_capabilities", toolArgs).pipe(
          Effect.map((capabilities) => summarizeWhoami(capabilities, auth)),
        ),
    };
  }

  if (command === "models") {
    const parsed = parseFlags(rest, {
      "--environment": { kind: "string" },
      "--search": { kind: "string" },
      "--refresh": { kind: "boolean" },
    });
    if (parsed.positionals.length > 0) {
      throw new AgentUsageError({
        message: `Unexpected argument for models: ${parsed.positionals[0]}`,
      });
    }
    const environmentId = parsed.strings.get("--environment");
    const search = parsed.strings.get("--search");
    const refresh = parsed.booleans.get("--refresh");
    const toolArgs: Record<string, unknown> = {
      ...(environmentId === undefined ? {} : { environmentId }),
      ...(search === undefined ? {} : { search }),
      ...(refresh ? { refresh: true } : {}),
    };
    return {
      pretty: parsed.pretty,
      run: (session) => callStructuredTool(session, "orchestrator_capabilities", toolArgs),
    };
  }

  if (command === "sessions") {
    const [subcommand, ...subRest] = rest;
    if (subcommand === undefined) {
      throw new AgentUsageError({
        message: "Missing sessions subcommand. Expected one of: list, read, send, wait, launch.",
      });
    }

    if (subcommand === "list") {
      const parsed = parseFlags(subRest, {
        "--project": { kind: "string" },
        "--all-projects": { kind: "boolean" },
        "--status": { kind: "string-array" },
        "--title": { kind: "string" },
        "--query": { kind: "string" },
        "--limit": { kind: "string" },
        "--include-subagents": { kind: "boolean" },
        "--environment": { kind: "string" },
      });
      if (parsed.positionals.length > 0) {
        throw new AgentUsageError({
          message: `Unexpected argument for sessions list: ${parsed.positionals[0]}`,
        });
      }
      const projectId = parsed.strings.get("--project");
      const allProjects = parsed.booleans.get("--all-projects") === true;
      if (projectId !== undefined && allProjects) {
        throw new AgentUsageError({ message: "Cannot combine --project and --all-projects." });
      }
      const limitRaw = parsed.strings.get("--limit");
      const limit = limitRaw === undefined ? undefined : parsePositiveInt(limitRaw, "--limit");
      const environmentId = parsed.strings.get("--environment");
      const query = parsed.strings.get("--query");

      if (query !== undefined) {
        if (allProjects) {
          throw new AgentUsageError({
            message:
              "Cannot combine --all-projects and --query. Use --query with --project <id> or the current project, or combine --all-projects with --title.",
          });
        }
        const trimmedQuery = query.trim();
        if (trimmedQuery.length === 0) {
          throw new AgentUsageError({ message: "Option --query must not be empty." });
        }
        const toolArgs: Record<string, unknown> = {
          query: trimmedQuery,
          ...(projectId === undefined ? {} : { projectId }),
          ...(limit === undefined ? {} : { limit }),
          ...(environmentId === undefined ? {} : { environmentId }),
        };
        return {
          pretty: parsed.pretty,
          run: (session) => callStructuredTool(session, "harpia_thread_search", toolArgs),
        };
      }

      const rawStatuses = parsed.stringArrays.get("--status");
      const statuses =
        rawStatuses === undefined
          ? undefined
          : rawStatuses
              .flatMap((entry) => entry.split(","))
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);
      const titleContains = parsed.strings.get("--title");
      const includeSubagents = parsed.booleans.get("--include-subagents") === true;
      const toolArgs: Record<string, unknown> = {
        ...(projectId === undefined ? {} : { projectId }),
        ...(allProjects ? { allProjects: true } : {}),
        ...(statuses !== undefined && statuses.length > 0 ? { statuses } : {}),
        ...(titleContains === undefined ? {} : { titleContains }),
        ...(limit === undefined ? {} : { limit }),
        ...(includeSubagents ? { includeSubagents: true } : {}),
        ...(environmentId === undefined ? {} : { environmentId }),
      };
      return {
        pretty: parsed.pretty,
        run: (session) => callStructuredTool(session, "harpia_thread_list", toolArgs),
      };
    }

    if (subcommand === "read") {
      const parsed = parseFlags(subRest, {
        "--limit": { kind: "string" },
        "--view": { kind: "string" },
        "--environment": { kind: "string" },
      });
      const [threadId, extra] = parsed.positionals;
      if (threadId === undefined) {
        throw new AgentUsageError({ message: "sessions read requires <threadId>." });
      }
      if (extra !== undefined) {
        throw new AgentUsageError({
          message: `Unexpected argument for sessions read: ${extra}`,
        });
      }
      const limitRaw = parsed.strings.get("--limit");
      const limit = limitRaw === undefined ? undefined : parsePositiveInt(limitRaw, "--limit");
      const viewRaw = parsed.strings.get("--view");
      const view = viewRaw === undefined ? undefined : parseEnum(viewRaw, THREAD_VIEWS, "--view");
      const environmentId = parsed.strings.get("--environment");
      const toolArgs: Record<string, unknown> = {
        threadId,
        ...(limit === undefined ? {} : { limit }),
        ...(view === undefined ? {} : { view }),
        ...(environmentId === undefined ? {} : { environmentId }),
      };
      return {
        pretty: parsed.pretty,
        run: (session) => callStructuredTool(session, "harpia_thread_read", toolArgs),
      };
    }

    if (subcommand === "send") {
      const parsed = parseFlags(subRest, {
        "--mode": { kind: "string" },
        "--wait": { kind: "boolean" },
        "--timeout": { kind: "string" },
        "--environment": { kind: "string" },
      });
      const [threadId, messageArg, extra] = parsed.positionals;
      if (threadId === undefined) {
        throw new AgentUsageError({
          message: "sessions send requires <threadId> and <message|->.",
        });
      }
      if (extra !== undefined) {
        throw new AgentUsageError({
          message: `Unexpected argument for sessions send: ${extra}`,
        });
      }
      const message = await resolveTextArg(messageArg, "message", readStdin);
      const modeRaw = parsed.strings.get("--mode");
      const mode = modeRaw === undefined ? undefined : parseEnum(modeRaw, SEND_MODES, "--mode");
      const wait = parsed.booleans.get("--wait") === true;
      const timeoutRaw = parsed.strings.get("--timeout");
      const timeoutMs =
        timeoutRaw === undefined ? undefined : parseTimeoutMs(timeoutRaw, "--timeout");
      const environmentId = parsed.strings.get("--environment");

      const sendArgs: Record<string, unknown> = {
        threadId,
        message,
        ...(mode === undefined ? {} : { mode }),
        ...(environmentId === undefined ? {} : { environmentId }),
      };
      return {
        pretty: parsed.pretty,
        run: Effect.fn("cli.agent.sessionsSend")(function* (session: McpToolSession) {
          const sendResult = yield* callStructuredTool(session, "harpia_thread_send", sendArgs);
          if (!wait) return sendResult;
          const runId =
            typeof sendResult === "object" &&
            sendResult !== null &&
            "runId" in sendResult &&
            typeof sendResult.runId === "string"
              ? sendResult.runId
              : undefined;
          const waitArgs: Record<string, unknown> = {
            threadId,
            ...(runId === undefined ? {} : { runId }),
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            ...(environmentId === undefined ? {} : { environmentId }),
          };
          const waitResult = yield* callStructuredTool(session, "harpia_thread_wait", waitArgs);
          return { send: sendResult, wait: waitResult };
        }),
      };
    }

    if (subcommand === "wait") {
      const parsed = parseFlags(subRest, {
        "--timeout": { kind: "string" },
        "--environment": { kind: "string" },
      });
      const [threadId, extra] = parsed.positionals;
      if (threadId === undefined) {
        throw new AgentUsageError({ message: "sessions wait requires <threadId>." });
      }
      if (extra !== undefined) {
        throw new AgentUsageError({
          message: `Unexpected argument for sessions wait: ${extra}`,
        });
      }
      const timeoutRaw = parsed.strings.get("--timeout");
      const timeoutMs =
        timeoutRaw === undefined ? undefined : parseTimeoutMs(timeoutRaw, "--timeout");
      const environmentId = parsed.strings.get("--environment");
      const toolArgs: Record<string, unknown> = {
        threadId,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(environmentId === undefined ? {} : { environmentId }),
      };
      return {
        pretty: parsed.pretty,
        run: (session) => callStructuredTool(session, "harpia_thread_wait", toolArgs),
      };
    }

    if (subcommand === "launch") {
      const parsed = parseFlags(subRest, {
        "--project": { kind: "string" },
        "--title": { kind: "string" },
        "--provider": { kind: "string" },
        "--model": { kind: "string" },
        "--worktree": { kind: "string" },
        "--environment": { kind: "string" },
      });
      const [promptArg, extra] = parsed.positionals;
      if (extra !== undefined) {
        throw new AgentUsageError({
          message: `Unexpected argument for sessions launch: ${extra}`,
        });
      }
      const projectId = parsed.strings.get("--project");
      if (projectId === undefined || projectId.trim().length === 0) {
        throw new AgentUsageError({ message: "sessions launch requires --project <id>." });
      }
      const message = await resolveTextArg(promptArg, "prompt", readStdin);
      const explicitTitle = parsed.strings.get("--title")?.trim();
      const title =
        explicitTitle !== undefined && explicitTitle.length > 0
          ? explicitTitle
          : deriveTitleFromPrompt(message);
      const provider = parsed.strings.get("--provider")?.trim();
      const model = parsed.strings.get("--model")?.trim();
      if (
        (provider !== undefined && model === undefined) ||
        (provider === undefined && model !== undefined)
      ) {
        throw new AgentUsageError({
          message: "sessions launch requires both --provider and --model when specifying a model.",
        });
      }
      const worktreeBranch = parsed.strings.get("--worktree")?.trim();
      const environmentId = parsed.strings.get("--environment");

      const toolArgs: Record<string, unknown> = {
        projectId: projectId.trim(),
        title,
        ...(explicitTitle === undefined ? { generateTitle: true } : {}),
        message,
        ...(provider !== undefined && model !== undefined
          ? { modelSelection: { instanceId: provider, model } }
          : {}),
        ...(worktreeBranch !== undefined && worktreeBranch.length > 0
          ? { workspaceStrategy: { type: "worktree", branch: worktreeBranch } }
          : {}),
        ...(environmentId === undefined ? {} : { environmentId }),
      };
      return {
        pretty: parsed.pretty,
        run: (session) => callStructuredTool(session, "harpia_thread_launch", toolArgs),
      };
    }

    throw new AgentUsageError({
      message: `Unknown sessions subcommand: ${subcommand}. Expected one of: list, read, send, wait, launch.`,
    });
  }

  if (command === "delegate") {
    const parsed = parseFlags(rest, {
      "--provider": { kind: "string" },
      "--model": { kind: "string" },
      "--role": { kind: "string" },
      "--title": { kind: "string" },
      "--isolation": { kind: "string" },
      "--wait": { kind: "boolean" },
      "--timeout": { kind: "string" },
      "--environment": { kind: "string" },
    });
    const [taskArg, extra] = parsed.positionals;
    if (extra !== undefined) {
      throw new AgentUsageError({ message: `Unexpected argument for delegate: ${extra}` });
    }
    const task = await resolveTextArg(taskArg, "task", readStdin);
    const provider = parsed.strings.get("--provider")?.trim();
    const model = parsed.strings.get("--model")?.trim();
    const environmentId = parsed.strings.get("--environment")?.trim();
    const roleRaw = parsed.strings.get("--role");
    const role = roleRaw === undefined ? undefined : parseEnum(roleRaw, DELEGATE_ROLES, "--role");
    const title = parsed.strings.get("--title")?.trim();
    const isolationRaw = parsed.strings.get("--isolation");
    const isolation =
      isolationRaw === undefined
        ? undefined
        : parseEnum(isolationRaw, DELEGATE_ISOLATIONS, "--isolation");
    const wait = parsed.booleans.get("--wait") === true;
    const timeoutRaw = parsed.strings.get("--timeout");
    const timeoutMs =
      timeoutRaw === undefined ? undefined : parseTimeoutMs(timeoutRaw, "--timeout");

    const target: Record<string, unknown> = {
      ...(provider === undefined || provider.length === 0
        ? {}
        : KNOWN_DRIVER_KINDS.has(provider)
          ? { driverKind: provider }
          : { providerInstanceId: provider }),
      ...(model === undefined || model.length === 0 ? {} : { model }),
      ...(environmentId === undefined || environmentId.length === 0 ? {} : { environmentId }),
    };
    const toolArgs: Record<string, unknown> = {
      task,
      ...(Object.keys(target).length > 0 ? { target } : {}),
      ...(role === undefined ? {} : { role }),
      ...(title === undefined || title.length === 0 ? {} : { title }),
      ...(isolation === undefined ? {} : { isolation }),
      ...(wait ? { mode: "wait" } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
    return {
      pretty: parsed.pretty,
      run: (session) => callStructuredTool(session, "delegate_task", toolArgs),
    };
  }

  if (command === "task") {
    const [subcommand, ...subRest] = rest;
    if (subcommand === "status") {
      const parsed = parseFlags(subRest, {});
      const [taskId, extra] = parsed.positionals;
      if (taskId === undefined) {
        throw new AgentUsageError({ message: "task status requires <taskId>." });
      }
      if (extra !== undefined) {
        throw new AgentUsageError({ message: `Unexpected argument for task status: ${extra}` });
      }
      return {
        pretty: parsed.pretty,
        run: (session) => callStructuredTool(session, "task_status", { taskId }),
      };
    }
    if (subcommand === "cancel") {
      const parsed = parseFlags(subRest, {
        "--reason": { kind: "string" },
      });
      const [taskId, extra] = parsed.positionals;
      if (taskId === undefined) {
        throw new AgentUsageError({ message: "task cancel requires <taskId>." });
      }
      if (extra !== undefined) {
        throw new AgentUsageError({ message: `Unexpected argument for task cancel: ${extra}` });
      }
      const reason = parsed.strings.get("--reason");
      const toolArgs: Record<string, unknown> = {
        taskId,
        ...(reason === undefined ? {} : { reason }),
      };
      return {
        pretty: parsed.pretty,
        run: (session) => callStructuredTool(session, "task_cancel", toolArgs),
      };
    }
    throw new AgentUsageError({
      message:
        subcommand === undefined
          ? "Missing task subcommand. Expected one of: status, cancel."
          : `Unknown task subcommand: ${subcommand}. Expected one of: status, cancel.`,
    });
  }

  if (command === "raw") {
    const parsed = parseFlags(rest, {});
    const [toolName, jsonArg, extra] = parsed.positionals;
    if (toolName === undefined) {
      throw new AgentUsageError({ message: "raw requires <toolName> [json|-]." });
    }
    if (extra !== undefined) {
      throw new AgentUsageError({ message: `Unexpected argument for raw: ${extra}` });
    }
    const toolArgs = await resolveJsonObjectArg(jsonArg, readStdin);
    return {
      pretty: parsed.pretty,
      run: (session) => callRawTool(session, toolName, toolArgs),
    };
  }

  throw new AgentUsageError({
    message: `Unknown command: ${command}. Run \`harpia-agent --help\` for usage.`,
  });
}

interface ParsedVaultShimArgs {
  readonly binary: string;
  readonly shimDir: string | undefined;
  readonly cliArgs: ReadonlyArray<string>;
}

function parseVaultShimArgs(args: ReadonlyArray<string>): ParsedVaultShimArgs {
  let binary: string | undefined;
  let shimDir: string | undefined;
  let cliArgs: ReadonlyArray<string> = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") {
      cliArgs = args.slice(i + 1);
      break;
    }
    if (token === "--binary") {
      binary = args[i + 1];
      i += 1;
      continue;
    }
    if (token === "--shim-dir") {
      shimDir = args[i + 1];
      i += 1;
      continue;
    }
    throw new AgentUsageError({ message: `Unknown vault-shim option: ${token}` });
  }

  const normalized = trimNonEmpty(binary);
  if (normalized === undefined || normalized.includes("/") || normalized.includes("\\")) {
    throw new AgentUsageError({ message: "vault-shim requires --binary <name>." });
  }
  return {
    binary: normalized,
    shimDir: trimNonEmpty(shimDir),
    cliArgs,
  };
}

const WINDOWS_SHELL_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;
const VAULT_SHIM_PASSTHROUGH_GUARD_ENV = "HARPIA_VAULT_SHIM_PASSTHROUGH";

function normalizeBinaryForComparison(binary: string): string {
  const trimmed = binary.trim().replace(/[/\\]+$/, "");
  const base = (trimmed.split(/[/\\]/).at(-1) ?? "").toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat)$/, "");
}

function escapeWindowsShellCommand(command: string): string {
  return NodePath.win32.normalize(command).replace(WINDOWS_SHELL_META_CHARS, "^$1");
}

function escapeWindowsShellArg(arg: string): string {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  // Double up trailing backslashes so the closing quote is not escaped away.
  escaped = escaped.replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  return escaped.replace(WINDOWS_SHELL_META_CHARS, "^$1");
}

function readWindowsPathDirs(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const dirs: Array<string> = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== "PATH" || typeof value !== "string") continue;
    for (const raw of value.split(";")) {
      const trimmed = raw
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .trim();
      if (trimmed.length > 0) dirs.push(trimmed);
    }
  }
  return dirs;
}

function readWindowsPathExts(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const rawValue = Object.entries(env).find(
    ([key, value]) =>
      key.toUpperCase() === "PATHEXT" && typeof value === "string" && value.trim().length > 0,
  )?.[1];
  const fallback = [".COM", ".EXE", ".BAT", ".CMD"];
  if (!rawValue) return fallback;
  const parsed: Array<string> = [];
  for (const entry of rawValue.split(";")) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    parsed.push(trimmed.startsWith(".") ? trimmed.toUpperCase() : `.${trimmed.toUpperCase()}`);
  }
  return parsed.length > 0 ? Array.from(new Set(parsed)) : fallback;
}

function defaultIsRegularFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function joinCandidatePath(dir: string, filename: string): string {
  if (dir.includes("\\") || /^[a-zA-Z]:/.test(dir)) {
    return NodePath.win32.join(dir, filename);
  }
  return NodePath.join(dir, filename);
}

function findInPathDirs(
  dirs: ReadonlyArray<string>,
  candidateNames: ReadonlyArray<string>,
  isFile: (filePath: string) => boolean,
): string | undefined {
  for (const dir of dirs) {
    for (const name of candidateNames) {
      const candidate = joinCandidatePath(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function buildWindowsExtCandidates(
  stem: string,
  pathExts: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const candidates: Array<string> = [];
  for (const ext of pathExts) {
    candidates.push(`${stem}${ext.toLowerCase()}`);
    candidates.push(`${stem}${ext}`);
  }
  return Array.from(new Set(candidates));
}

function resolveWindowsComSpec(env: NodeJS.ProcessEnv): string {
  const comSpec = Object.entries(env)
    .find(
      ([key, value]) =>
        key.toUpperCase() === "COMSPEC" && typeof value === "string" && value.trim().length > 0,
    )?.[1]
    ?.trim();
  if (comSpec) return comSpec;
  const systemRoot = Object.entries(env)
    .find(
      ([key, value]) =>
        key.toUpperCase() === "SYSTEMROOT" && typeof value === "string" && value.trim().length > 0,
    )?.[1]
    ?.trim();
  return systemRoot ? NodePath.win32.join(systemRoot, "System32", "cmd.exe") : "cmd.exe";
}

export interface PassthroughSpawnSpec {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
  readonly windowsVerbatimArguments?: boolean;
}

export function resolvePassthroughSpawnSpec(input: {
  readonly binary: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly isFile?: (filePath: string) => boolean;
}): PassthroughSpawnSpec {
  const platform = input.platform ?? (NodePath.sep === "\\" ? "win32" : "linux");
  if (platform !== "win32") {
    return { command: input.binary, args: [...input.args], shell: false };
  }

  const dirs = readWindowsPathDirs(input.env);
  const pathExts = readWindowsPathExts(input.env);
  const isFile = input.isFile ?? defaultIsRegularFile;
  const ext = NodePath.win32.extname(input.binary);
  const upperExt = ext.toUpperCase();
  const hasExecutableExt =
    ext.length > 0 && (pathExts.includes(upperExt) || /^\.(?:EXE|CMD|BAT)$/.test(upperExt));

  let resolvedExecutable: string | undefined;
  if (hasExecutableExt) {
    const stem = input.binary.slice(0, -ext.length);
    const exactCandidates = Array.from(
      new Set([input.binary, `${stem}${ext.toLowerCase()}`, `${stem}${upperExt}`]),
    );
    resolvedExecutable = findInPathDirs(dirs, exactCandidates, isFile);
    if (
      resolvedExecutable === undefined &&
      stem.length > 0 &&
      /^\.(?:EXE|CMD|BAT)$/.test(upperExt)
    ) {
      resolvedExecutable = findInPathDirs(dirs, buildWindowsExtCandidates(stem, pathExts), isFile);
    }
  } else {
    resolvedExecutable = findInPathDirs(
      dirs,
      buildWindowsExtCandidates(input.binary, pathExts),
      isFile,
    );
  }

  const resolvedCommand = resolvedExecutable ?? input.binary;
  const resolvedExt = NodePath.win32.extname(resolvedCommand).toLowerCase();
  if (resolvedExt === ".cmd" || resolvedExt === ".bat") {
    const commandLine = [
      escapeWindowsShellCommand(resolvedCommand),
      ...input.args.map(escapeWindowsShellArg),
    ].join(" ");
    return {
      command: resolveWindowsComSpec(input.env),
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }

  return {
    command: resolvedCommand,
    args: [...input.args],
    shell: false,
  };
}

function readPassthroughGuardBinaries(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> {
  const entries = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== VAULT_SHIM_PASSTHROUGH_GUARD_ENV || typeof value !== "string") {
      continue;
    }
    for (const item of value.split(",")) {
      const normalized = normalizeBinaryForComparison(item);
      if (normalized.length > 0) entries.add(normalized);
    }
  }
  return entries;
}

function withPassthroughGuard(
  env: NodeJS.ProcessEnv,
  activeBinaries: ReadonlySet<string>,
  targetBinary: string,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === VAULT_SHIM_PASSTHROUGH_GUARD_ENV) continue;
    next[key] = value;
  }
  next[VAULT_SHIM_PASSTHROUGH_GUARD_ENV] = [...activeBinaries, targetBinary].join(",");
  return next;
}

function defaultPassthroughSpawn(input: {
  readonly binary: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly stderr: { write(chunk: string): unknown };
}): Promise<number> {
  const spec = resolvePassthroughSpawnSpec({
    binary: input.binary,
    args: input.args,
    env: input.env,
  });
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(spec.command, [...spec.args], {
      env: input.env,
      stdio: "inherit",
      shell: spec.shell,
      ...(spec.windowsVerbatimArguments === undefined
        ? {}
        : { windowsVerbatimArguments: spec.windowsVerbatimArguments }),
    });
    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      input.stderr.write(
        code === "ENOENT"
          ? `${input.binary}: command not found\n`
          : `Failed to execute '${input.binary}': ${err.message}\n`,
      );
      resolve(code === "ENOENT" ? 127 : 1);
    });
    child.on("close", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      resolve(signal ? 128 : 1);
    });
  });
}

async function runVaultShimCommand(
  args: ReadonlyArray<string>,
  runtime: AgentCliRuntime,
  env: Readonly<Record<string, string | undefined>>,
  stdout: { write(chunk: string): unknown },
  stderr: { write(chunk: string): unknown },
): Promise<number> {
  let parsed: ParsedVaultShimArgs;
  try {
    parsed = parseVaultShimArgs(args);
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const targetBinary = normalizeBinaryForComparison(parsed.binary);
  const activePassthroughBinaries = readPassthroughGuardBinaries(env);
  if (activePassthroughBinaries.has(targetBinary)) {
    stderr.write(
      `Harpia CLI Vault: blocked recursive passthrough for '${parsed.binary}' (no real executable found outside shim PATH).\n`,
    );
    return 127;
  }

  const baseEnv: NodeJS.ProcessEnv = { ...env };
  const strippedEnv = stripAgentCliShimDirs(
    baseEnv,
    parsed.shimDir,
    NodePath.sep === "\\" ? "win32" : "linux",
  );
  const passthroughEnv = withPassthroughGuard(strippedEnv, activePassthroughBinaries, targetBinary);
  const runPassthrough = () =>
    runtime.passthrough !== undefined
      ? runtime.passthrough({
          binary: parsed.binary,
          args: parsed.cliArgs,
          env: passthroughEnv,
        })
      : defaultPassthroughSpawn({
          binary: parsed.binary,
          args: parsed.cliArgs,
          env: passthroughEnv,
          stderr,
        });

  const auth = resolveAgentAuth(env);
  if ("error" in auth) {
    return runPassthrough();
  }

  const runInSession =
    runtime.withSession ??
    ((resolvedAuth, use) =>
      mcpToolSession({
        endpoint: resolvedAuth.endpoint,
        authorization: resolvedAuth.authorization,
        clientName: "harpia-vault-shim",
        ...(runtime.fetchImplementation === undefined
          ? {}
          : { fetchImplementation: runtime.fetchImplementation }),
      }).pipe(Effect.flatMap(use), Effect.scoped));

  type ShimResolution =
    | { readonly kind: "passthrough" }
    | { readonly kind: "error"; readonly exitCode: number; readonly message: string }
    | { readonly kind: "ran"; readonly result: unknown };

  const shimOutcome = await Effect.runPromise(
    Effect.result(
      runInSession(auth, (session) =>
        Effect.gen(function* () {
          const status = yield* callStructuredTool(session, "harpia_vault_status", {});
          const statusRecord =
            typeof status === "object" && status !== null
              ? (status as { readonly cliProfiles?: unknown })
              : {};
          const rawProfiles = Array.isArray(statusRecord.cliProfiles)
            ? statusRecord.cliProfiles
            : [];
          const matchingProfiles: Array<{ readonly name: string; readonly binary: string }> = [];
          for (const item of rawProfiles) {
            if (typeof item !== "object" || item === null) continue;
            const entry = item as { readonly name?: unknown; readonly binary?: unknown };
            if (typeof entry.name !== "string" || typeof entry.binary !== "string") continue;
            if (normalizeBinaryForComparison(entry.binary) === targetBinary) {
              matchingProfiles.push({ name: entry.name, binary: entry.binary });
            }
          }

          const explicitProfile = trimNonEmpty(env.HARPIA_VAULT_PROFILE);
          if (explicitProfile !== undefined) {
            const exact = matchingProfiles.find((p) => p.name === explicitProfile);
            if (exact === undefined) {
              const available =
                matchingProfiles.length > 0
                  ? ` Available for '${parsed.binary}': ${matchingProfiles.map((p) => p.name).join(", ")}.`
                  : "";
              return {
                kind: "error",
                exitCode: 2,
                message: `Harpia CLI Vault: HARPIA_VAULT_PROFILE='${explicitProfile}' did not match any profile for '${parsed.binary}'.${available}`,
              } satisfies ShimResolution;
            }
            matchingProfiles.length = 0;
            matchingProfiles.push(exact);
          }

          if (matchingProfiles.length === 0) {
            return { kind: "passthrough" } satisfies ShimResolution;
          }

          if (matchingProfiles.length > 1) {
            const names = matchingProfiles.map((p) => p.name).join(", ");
            return {
              kind: "error",
              exitCode: 2,
              message:
                `Harpia CLI Vault: multiple profiles match '${parsed.binary}' in this scope: ${names}.\n` +
                `Call harpia_vault_run_cli({ profileName: "<profile>", args: [...] }) or set HARPIA_VAULT_PROFILE=<profile>.`,
            } satisfies ShimResolution;
          }

          const selectedProfile = matchingProfiles[0]!;
          const result = yield* callStructuredTool(session, "harpia_vault_run_cli", {
            profileName: selectedProfile.name,
            args: [...parsed.cliArgs],
            cwd: runtime.cwd ?? process.cwd(),
            waitForSso: true,
          }).pipe(
            Effect.mapError(
              (err) =>
                new AgentToolError({
                  message: `Harpia CLI Vault (${selectedProfile.name}): ${err.message.replaceAll(/\s*\n\s*/g, " ")}`,
                }),
            ),
          );
          return { kind: "ran", result } satisfies ShimResolution;
        }),
      ),
    ),
  );

  if (Result.isFailure(shimOutcome)) {
    const failure = shimOutcome.failure;
    const message = isAgentToolError(failure)
      ? failure.message
      : `Harpia CLI Vault failed: ${failure.message.replaceAll(/\s*\n\s*/g, " ")}`;
    stderr.write(`${message}\n`);
    return 1;
  }

  const resolved = shimOutcome.success;
  if (resolved.kind === "passthrough") {
    return runPassthrough();
  }
  if (resolved.kind === "error") {
    stderr.write(`${resolved.message}\n`);
    return resolved.exitCode;
  }

  const runResult =
    typeof resolved.result === "object" && resolved.result !== null
      ? (resolved.result as {
          readonly exitCode?: unknown;
          readonly stdout?: unknown;
          readonly stderr?: unknown;
          readonly timedOut?: unknown;
          readonly ssoPending?: unknown;
        })
      : {};
  if (typeof runResult.stdout === "string" && runResult.stdout.length > 0) {
    stdout.write(runResult.stdout);
  }
  if (typeof runResult.stderr === "string" && runResult.stderr.length > 0) {
    stderr.write(runResult.stderr);
  }
  if (typeof runResult.ssoPending === "object" && runResult.ssoPending !== null) {
    const pending = runResult.ssoPending as {
      readonly challengeId?: unknown;
      readonly verificationUrl?: unknown;
    };
    const challengeSuffix =
      typeof pending.challengeId === "string" ? ` (challenge ${pending.challengeId})` : "";
    const urlSuffix =
      typeof pending.verificationUrl === "string" ? ` URL: ${pending.verificationUrl}` : "";
    stderr.write(
      `Harpia CLI Vault: SSO sign-in is pending approval in Harpia${challengeSuffix}.${urlSuffix}\n`,
    );
    return 75;
  }
  if (runResult.timedOut === true) {
    return 124;
  }
  return typeof runResult.exitCode === "number" ? runResult.exitCode : 0;
}

export async function runAgentCli(
  args: ReadonlyArray<string>,
  runtime: AgentCliRuntime = {},
): Promise<number> {
  const env = runtime.env ?? process.env;
  const readStdin = runtime.readStdin ?? defaultReadStdin;
  const stdout = runtime.stdout ?? process.stdout;
  const stderr = runtime.stderr ?? process.stderr;

  if (args[0] === "vault-shim") {
    return runVaultShimCommand(args.slice(1), runtime, env, stdout, stderr);
  }

  if (args.length === 0 || hasHelpFlag(args)) {
    stdout.write(`${USAGE_TEXT}\n`);
    return 0;
  }

  const spoofingFlag = findSpoofingFlag(args);
  if (spoofingFlag !== undefined) {
    stderr.write(
      `Refused flag ${spoofingFlag}: caller identity is server-verified from the session token and cannot be overridden.\n`,
    );
    return 2;
  }

  let execution: CommandExecution;
  try {
    execution = await parseCommand(args, readStdin);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${message}\n`);
    return 2;
  }

  const auth = resolveAgentAuth(env);
  if ("error" in auth) {
    stderr.write(`${auth.error}\n`);
    return 2;
  }

  const runInSession =
    runtime.withSession ??
    ((resolvedAuth, use) =>
      mcpToolSession({
        endpoint: resolvedAuth.endpoint,
        authorization: resolvedAuth.authorization,
        clientName: "harpia-agent-cli",
        ...(runtime.fetchImplementation === undefined
          ? {}
          : { fetchImplementation: runtime.fetchImplementation }),
      }).pipe(Effect.flatMap(use), Effect.scoped));

  const outcome = await Effect.runPromise(
    Effect.result(runInSession(auth, (session) => execution.run(session, auth))),
  );
  if (Result.isFailure(outcome)) {
    const failure = outcome.failure;
    const message = isAgentToolError(failure)
      ? failure.message
      : `harpia-agent failed: ${failure.message.replaceAll(/\s*\n\s*/g, " ")}`;
    stderr.write(`${message.replaceAll(/\s*\n\s*/g, " ")}\n`);
    return 1;
  }
  const serialized = execution.pretty
    ? JSON.stringify(outcome.success, null, 2)
    : JSON.stringify(outcome.success);
  stdout.write(`${serialized}\n`);
  return 0;
}

/** Fast-path entrypoint invoked from `binMain.ts` before loading `effect/cli`. */
export async function runAgentCliFastPath(args: ReadonlyArray<string>): Promise<void> {
  const exitCode = await runAgentCli(args);
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
