// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns arbitrary user-configured MCP stdio binaries with direct JSON-RPC stdin/stdout piping
import * as NodeChildProcess from "node:child_process";
import {
  type McpProbeTool,
  McpServerName,
  McpServerProbeError,
  type McpServerProbeInput,
  type McpServerProbeResult,
  mcpServerVariableRecord,
  type McpServerTransport,
  type ResolvedMcpServer,
} from "@harpia/contracts";
import { resolveProjectSettings } from "@harpia/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerSettingsService } from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { REFERENCE } from "./mcpEnvironmentReferences.ts";

const PROBE_TIMEOUT_MS = 10_000;
const SIGKILL_ESCALATION_MS = 1_500;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_ERROR_CHARS = 400;
const MAX_BODY_BYTES = 1024 * 1024;
const MIN_SCRUB_SECRET_LEN = 4;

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
  return value.replace(REFERENCE, (match, name: string, fallback: string | undefined) => {
    const resolved = env[name];
    if (fallback !== undefined) {
      return resolved === undefined || resolved === "" ? fallback : resolved;
    }
    return resolved === undefined ? match : resolved;
  });
}

function expandTransportEnvRefs(
  transport: McpServerTransport,
  env: NodeJS.ProcessEnv,
): McpServerTransport {
  const expand = (value: string) => expandEnvRefs(value, env);
  if (transport.type === "stdio") {
    return {
      ...transport,
      command: expand(transport.command),
      args: transport.args.map(expand),
      env: transport.env.map((v) => ({ ...v, value: expand(v.value) })),
    };
  }
  return {
    ...transport,
    url: expand(transport.url),
    headers: transport.headers.map((v) => ({ ...v, value: expand(v.value) })),
    ...(transport.oauth === undefined
      ? {}
      : {
          oauth: {
            ...transport.oauth,
            clientId: expand(transport.oauth.clientId),
            ...(transport.oauth.clientSecret === undefined
              ? {}
              : {
                  clientSecret: {
                    ...transport.oauth.clientSecret,
                    value: expand(transport.oauth.clientSecret.value),
                  },
                }),
          },
        }),
  };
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

function parseRpcPayload(
  contentType: string,
  body: string,
  expectedId?: number | string,
): JsonRpcResponse | undefined {
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  if (
    contentType.includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:")
  ) {
    const lines = trimmed.split(/\r?\n/);
    let fallback: JsonRpcResponse | undefined;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (!isRecord(parsed)) continue;
        if (!("result" in parsed || "error" in parsed)) continue;
        const response = parsed as JsonRpcResponse;
        if (expectedId !== undefined && response.id === expectedId) {
          return response;
        }
        fallback ??= response;
      } catch {
        // Keep scanning earlier SSE frames.
      }
    }
    return fallback;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? (parsed as JsonRpcResponse) : undefined;
  } catch {
    return undefined;
  }
}

function collectSensitiveValues(
  transport: McpServerTransport,
  extraSecrets: ReadonlyArray<string | undefined> = [],
): ReadonlyArray<string> {
  const values = new Set<string>();
  const addValue = (raw: string | undefined) => {
    if (raw === undefined) return;
    if (raw.length >= MIN_SCRUB_SECRET_LEN) values.add(raw);
    const expanded = expandEnvRefs(raw, process.env);
    if (expanded.length >= MIN_SCRUB_SECRET_LEN) values.add(expanded);
  };
  const variables = transport.type === "stdio" ? transport.env : transport.headers;
  for (const variable of variables) {
    if (!variable.sensitive) continue;
    addValue(variable.value);
  }
  if (transport.type === "http" && transport.oauth?.clientSecret?.sensitive) {
    addValue(transport.oauth.clientSecret.value);
  }
  for (const secret of extraSecrets) {
    if (secret !== undefined && secret.length >= MIN_SCRUB_SECRET_LEN) {
      values.add(secret);
    }
  }
  return [...values].toSorted((a, b) => b.length - a.length);
}

function scrubSecrets(text: string, secrets: ReadonlyArray<string>): string {
  let scrubbed = text;
  for (const secret of secrets) {
    if (secret.length < MIN_SCRUB_SECRET_LEN) continue;
    scrubbed = scrubbed.split(secret).join("[REDACTED]");
  }
  return scrubbed;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error("MCP response exceeded 1 MiB limit.");
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("MCP response exceeded 1 MiB limit.");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error("MCP response exceeded 1 MiB limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

type ProbeOutcome = Omit<McpServerProbeResult, "name" | "latencyMs" | "checkedAt"> & {
  readonly httpStatus?: number;
};

async function probeStdio(
  transport: Extract<McpServerTransport, { readonly type: "stdio" }>,
): Promise<ProbeOutcome> {
  const rawVars = mcpServerVariableRecord(transport.env);
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(rawVars)) {
    childEnv[key] = value;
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

    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits before reading stdin.
    });

    const writeLine = (payload: string) => {
      if (!child.stdin.destroyed && child.stdin.writable) {
        try {
          child.stdin.write(payload);
        } catch {
          // Ignore write failures if the pipe closed concurrently.
        }
      }
    };

    const finish = (result: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      if (child.exitCode === null && child.signalCode === null) {
        // oxlint-disable-next-line effecttsgo/global-timers -- escalates SIGTERM to SIGKILL if a probed stdio child refuses to exit
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore already-exited child.
          }
        }, SIGKILL_ESCALATION_MS);
        killTimer.unref?.();
        child.once("exit", () => {
          clearTimeout(killTimer);
        });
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

    child.on("close", (code, signal) => {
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
      if (settled) return;
      stdoutBuf += chunk.toString("utf8");
      if (Buffer.byteLength(stdoutBuf, "utf8") > MAX_BODY_BYTES) {
        finish({
          status: "error",
          tools: [],
          error: "MCP server stdout exceeded 1 MiB limit.",
        });
        return;
      }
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

        const isRpcResponse = !("method" in msg) && ("result" in msg || "error" in msg);
        if (isRpcResponse && msg.id === 1 && !initialized) {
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
          writeLine(`${notify}\n${listReq}\n`);
        } else if (isRpcResponse && initialized && msg.id === 2) {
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
    writeLine(`${initReq}\n`);
  });
}

async function probeHttp(
  transport: Extract<McpServerTransport, { readonly type: "http" }>,
  bearerToken?: string,
): Promise<ProbeOutcome> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(transport.url);
  } catch {
    return { status: "error", tools: [], error: "Invalid MCP server URL." };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      status: "error",
      tools: [],
      error: "Only http:// and https:// MCP server URLs are supported.",
    };
  }

  const rawHeaders = mcpServerVariableRecord(transport.headers);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (bearerToken !== undefined && key.toLowerCase() === "authorization") continue;
    headers[key] = value;
  }
  if (bearerToken !== undefined) {
    headers.authorization = `Bearer ${bearerToken}`;
  }

  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);

  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- standalone probe helper handles raw JSON-RPC and SSE responses with AbortSignal timeout
    const initResponse = await fetch(parsedUrl.toString(), {
      method: "POST",
      headers,
      redirect: "error",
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
        httpStatus: initResponse.status,
      };
    }

    if (!initResponse.ok) {
      return {
        status: "error",
        tools: [],
        error: `Server responded with HTTP ${initResponse.status}.`,
        httpStatus: initResponse.status,
      };
    }

    const sessionId = initResponse.headers.get("mcp-session-id");
    const initBody = await readBoundedText(initResponse, MAX_BODY_BYTES);
    const initPayload = parseRpcPayload(
      initResponse.headers.get("content-type") ?? "",
      initBody,
      1,
    );
    if (initPayload?.error) {
      return {
        status: "error",
        tools: [],
        error: trimError(initPayload.error.message ?? "MCP initialize failed."),
      };
    }
    if (initPayload === undefined || initPayload.result === undefined) {
      return {
        status: "error",
        tools: [],
        error: "Invalid MCP JSON-RPC response.",
      };
    }

    const serverInfo = extractServerInfo(initPayload.result);
    const nextHeaders: Record<string, string> = {
      ...headers,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };

    try {
      // oxlint-disable-next-line effecttsgo/global-fetch -- standalone probe helper sends MCP notifications/initialized before listing tools
      await fetch(parsedUrl.toString(), {
        method: "POST",
        headers: nextHeaders,
        redirect: "error",
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
        signal,
      });
    } catch {
      // Best-effort notification.
    }

    let tools: ReadonlyArray<McpProbeTool> = [];
    try {
      // oxlint-disable-next-line effecttsgo/global-fetch -- standalone probe helper handles raw JSON-RPC and SSE responses with AbortSignal timeout
      const listResponse = await fetch(parsedUrl.toString(), {
        method: "POST",
        headers: nextHeaders,
        redirect: "error",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
        signal,
      });
      if (listResponse.ok) {
        const listBody = await readBoundedText(listResponse, MAX_BODY_BYTES);
        const listPayload = parseRpcPayload(
          listResponse.headers.get("content-type") ?? "",
          listBody,
          2,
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
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);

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
    const expandedTransport = expandTransportEnvRefs(server.transport, process.env);
    const extraSecrets: Array<string | undefined> = [];
    let outcome: ProbeOutcome;

    if (expandedTransport.type === "stdio") {
      const stdioTransport = expandedTransport;
      outcome = yield* Effect.tryPromise({
        try: () => probeStdio(stdioTransport),
        catch: (cause) =>
          new McpServerProbeError({
            message: `Failed to probe MCP server "${input.name}".`,
            cause,
          }),
      });
    } else {
      const httpTransport = expandedTransport;
      const resolvedServer: ResolvedMcpServer = {
        name: McpServerName.make(input.name),
        transport: httpTransport,
      };
      const initialToken = Option.isSome(oauth)
        ? yield* oauth.value.accessToken(resolvedServer)
        : undefined;
      extraSecrets.push(initialToken);
      outcome = yield* Effect.tryPromise({
        try: () => probeHttp(httpTransport, initialToken),
        catch: (cause) =>
          new McpServerProbeError({
            message: `Failed to probe MCP server "${input.name}".`,
            cause,
          }),
      });
      if (outcome.httpStatus === 401 && initialToken !== undefined && Option.isSome(oauth)) {
        const refreshedToken = yield* oauth.value.accessToken(resolvedServer, initialToken);
        extraSecrets.push(refreshedToken);
        if (refreshedToken !== undefined && refreshedToken !== initialToken) {
          outcome = yield* Effect.tryPromise({
            try: () => probeHttp(httpTransport, refreshedToken),
            catch: (cause) =>
              new McpServerProbeError({
                message: `Failed to probe MCP server "${input.name}".`,
                cause,
              }),
          });
        }
      }
    }

    const secrets = collectSensitiveValues(server.transport, extraSecrets);
    const { httpStatus: _httpStatus, error, ...restOutcome } = outcome;
    const scrubbedError = error === undefined ? undefined : scrubSecrets(error, secrets);

    const finishedAt = yield* Clock.currentTimeMillis;
    return {
      name: input.name,
      ...restOutcome,
      ...(scrubbedError === undefined ? {} : { error: scrubbedError }),
      latencyMs: Math.max(0, finishedAt - startedAt),
      checkedAt,
    } satisfies McpServerProbeResult;
  });

  return McpHealthCheck.of({ probeServer });
});

export const layer = Layer.effect(McpHealthCheck, make);
