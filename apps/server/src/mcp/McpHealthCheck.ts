// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns arbitrary user-configured MCP stdio binaries with direct JSON-RPC stdin/stdout piping
import * as NodeChildProcess from "node:child_process";
import {
  type McpProbeTool,
  McpServerProbeError,
  type McpServerProbeInput,
  type McpServerProbeResult,
  mcpServerVariableRecord,
  type McpServerTransport,
} from "@harpia/contracts";
import { resolveProjectSettings } from "@harpia/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerSettingsService } from "../serverSettings.ts";

const PROBE_TIMEOUT_MS = 10_000;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_ERROR_CHARS = 400;

interface JsonRpcResponse {
  readonly id?: number | string;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function trimError(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS)}…` : cleaned;
}

function expandEnvRefs(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
    const resolved = env[name];
    return resolved === undefined ? match : resolved;
  });
}

function extractTools(result: unknown): ReadonlyArray<McpProbeTool> {
  if (!isRecord(result) || !Array.isArray(result.tools)) return [];
  const tools: McpProbeTool[] = [];
  for (const item of result.tools) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (name.length === 0) continue;
    const description =
      typeof item.description === "string" && item.description.trim().length > 0
        ? item.description.trim()
        : undefined;
    tools.push(description === undefined ? { name } : { name, description });
  }
  return tools;
}

function extractServerInfo(
  result: unknown,
): { readonly name: string; readonly version?: string } | undefined {
  if (!isRecord(result) || !isRecord(result.serverInfo)) return undefined;
  const info = result.serverInfo;
  if (typeof info.name !== "string" || info.name.trim().length === 0) return undefined;
  const version =
    typeof info.version === "string" && info.version.trim().length > 0
      ? info.version.trim()
      : undefined;
  return version === undefined ? { name: info.name.trim() } : { name: info.name.trim(), version };
}

function parseRpcPayload(contentType: string, body: string): JsonRpcResponse | undefined {
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  if (
    contentType.includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:")
  ) {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed)) return parsed as JsonRpcResponse;
      } catch {
        // Keep scanning earlier SSE frames.
      }
    }
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? (parsed as JsonRpcResponse) : undefined;
  } catch {
    return undefined;
  }
}

async function probeStdio(
  transport: Extract<McpServerTransport, { readonly type: "stdio" }>,
): Promise<Omit<McpServerProbeResult, "name" | "latencyMs" | "checkedAt">> {
  const rawVars = mcpServerVariableRecord(transport.env);
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(rawVars)) {
    childEnv[key] = expandEnvRefs(value, process.env);
  }

  return await new Promise((resolve) => {
    let settled = false;
    let stdoutBuf = "";
    let stderrBuf = "";
    let serverInfo: { readonly name: string; readonly version?: string } | undefined;
    let initialized = false;

    const child = NodeChildProcess.spawn(transport.command, [...transport.args], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const finish = (result: Omit<McpServerProbeResult, "name" | "latencyMs" | "checkedAt">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      resolve(result);
    };

    // oxlint-disable-next-line effecttsgo/global-timers -- bounds raw Node child_process stdio handshake inside standalone Promise helper
    const timer = setTimeout(() => {
      const detail = trimError(stderrBuf);
      finish({
        status: "error",
        tools: [],
        error:
          detail.length > 0
            ? `Timed out waiting for MCP handshake (${detail})`
            : "Timed out waiting for MCP handshake.",
      });
    }, PROBE_TIMEOUT_MS);

    child.on("error", (err) => {
      finish({
        status: "error",
        tools: [],
        error: trimError(err.message || "Failed to start MCP command."),
      });
    });

    child.on("exit", (code, signal) => {
      if (settled) return;
      const detail = trimError(stderrBuf);
      const reason =
        detail.length > 0
          ? detail
          : `Process exited before responding (code ${code ?? "null"}, signal ${signal ?? "none"}).`;
      finish({ status: "error", tools: [], error: reason });
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 2048) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      let newlineIdx = stdoutBuf.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = stdoutBuf.slice(0, newlineIdx).trim();
        stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
        newlineIdx = stdoutBuf.indexOf("\n");
        if (line.length === 0) continue;
        let msg: JsonRpcResponse;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!isRecord(parsed)) continue;
          msg = parsed as JsonRpcResponse;
        } catch {
          continue;
        }

        if (msg.id === 1 && !initialized) {
          if (msg.error) {
            finish({
              status: "error",
              tools: [],
              error: trimError(msg.error.message ?? "MCP initialize failed."),
            });
            return;
          }
          initialized = true;
          serverInfo = extractServerInfo(msg.result);
          const notify = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
          const listReq = JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          });
          child.stdin.write(`${notify}\n${listReq}\n`);
        } else if (msg.id === 2) {
          const tools = msg.error ? [] : extractTools(msg.result);
          finish({
            status: "connected",
            ...(serverInfo === undefined ? {} : { serverInfo }),
            tools,
          });
          return;
        }
      }
    });

    const initReq = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "harpia-probe", version: "1.0.0" },
      },
    });
    child.stdin.write(`${initReq}\n`);
  });
}

async function probeHttp(
  transport: Extract<McpServerTransport, { readonly type: "http" }>,
): Promise<Omit<McpServerProbeResult, "name" | "latencyMs" | "checkedAt">> {
  const rawHeaders = mcpServerVariableRecord(transport.headers);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  for (const [key, value] of Object.entries(rawHeaders)) {
    headers[key] = expandEnvRefs(value, process.env);
  }

  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);

  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- standalone probe helper handles raw JSON-RPC and SSE responses with AbortSignal timeout
    const initResponse = await fetch(transport.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "harpia-probe", version: "1.0.0" },
        },
      }),
      signal,
    });

    if (initResponse.status === 401 || initResponse.status === 403) {
      return {
        status: "auth_required",
        tools: [],
        error: `Authentication required (HTTP ${initResponse.status}).`,
      };
    }

    if (!initResponse.ok) {
      return {
        status: "error",
        tools: [],
        error: `Server responded with HTTP ${initResponse.status}.`,
      };
    }

    const sessionId = initResponse.headers.get("mcp-session-id");
    const initBody = await initResponse.text();
    const initPayload = parseRpcPayload(initResponse.headers.get("content-type") ?? "", initBody);
    if (initPayload?.error) {
      return {
        status: "error",
        tools: [],
        error: trimError(initPayload.error.message ?? "MCP initialize failed."),
      };
    }

    const serverInfo = extractServerInfo(initPayload?.result);
    const nextHeaders: Record<string, string> = {
      ...headers,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };

    let tools: ReadonlyArray<McpProbeTool> = [];
    try {
      // oxlint-disable-next-line effecttsgo/global-fetch -- standalone probe helper handles raw JSON-RPC and SSE responses with AbortSignal timeout
      const listResponse = await fetch(transport.url, {
        method: "POST",
        headers: nextHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
        signal,
      });
      if (listResponse.ok) {
        const listBody = await listResponse.text();
        const listPayload = parseRpcPayload(
          listResponse.headers.get("content-type") ?? "",
          listBody,
        );
        if (listPayload && !listPayload.error) {
          tools = extractTools(listPayload.result);
        }
      }
    } catch {
      // Handshake succeeded; tool listing is best-effort for status checks.
    }

    return {
      status: "connected",
      ...(serverInfo === undefined ? {} : { serverInfo }),
      tools,
    };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === "AbortError" || err.name === "TimeoutError"
          ? "Timed out connecting to MCP server."
          : trimError(err.message)
        : "Failed to connect to MCP server.";
    return { status: "error", tools: [], error: message };
  }
}

export class McpHealthCheck extends Context.Service<
  McpHealthCheck,
  {
    readonly probeServer: (
      input: McpServerProbeInput,
    ) => Effect.Effect<McpServerProbeResult, McpServerProbeError>;
  }
>()("harpia/mcp/McpHealthCheck") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettingsService;

  const probeServer = Effect.fn("McpHealthCheck.probeServer")(function* (
    input: McpServerProbeInput,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new McpServerProbeError({
            message: "Failed to read server settings.",
            cause,
          }),
      ),
    );
    const effective = resolveProjectSettings(settings, input.projectId ?? null).settings;
    const server = effective.mcpServers[input.name];
    if (server === undefined) {
      return yield* new McpServerProbeError({
        message: `MCP server "${input.name}" is not configured.`,
      });
    }

    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!server.enabled) {
      return {
        name: input.name,
        status: "disabled",
        latencyMs: 0,
        tools: [],
        checkedAt,
      } satisfies McpServerProbeResult;
    }

    const startedAt = yield* Clock.currentTimeMillis;
    const outcome = yield* Effect.tryPromise({
      try: () =>
        server.transport.type === "stdio"
          ? probeStdio(server.transport)
          : probeHttp(server.transport),
      catch: (cause) =>
        new McpServerProbeError({
          message: `Failed to probe MCP server "${input.name}".`,
          cause,
        }),
    });

    const finishedAt = yield* Clock.currentTimeMillis;
    return {
      name: input.name,
      ...outcome,
      latencyMs: Math.max(0, finishedAt - startedAt),
      checkedAt,
    } satisfies McpServerProbeResult;
  });

  return McpHealthCheck.of({ probeServer });
});

export const layer = Layer.effect(McpHealthCheck, make);
