// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns pooled user-configured MCP stdio binaries with direct JSON-RPC stdin/stdout piping
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- hashes materialized server configs for cache/pool keying without retaining raw secrets in keys
import * as NodeCrypto from "node:crypto";
import {
  mcpServerVariableRecord,
  type McpServerTransport,
  type ProjectId,
  type ResolvedMcpServer,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
  type ThreadToolOverrides,
} from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import { McpSchema } from "effect/ai";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import type { SearchableTool } from "./McpToolExposure.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

/**
 * Unambiguous external MCP tool identifier: `ext:<server>/<tool>`.
 * `McpServerName` disallows `/`, so splitting on the first `/` after `ext:` is strictly injective
 * even when server or tool names contain `__` or `-`.
 */
export const EXTERNAL_MCP_TOOL_PREFIX = "ext:";
export const EXTERNAL_MCP_CATEGORY_PREFIX = "mcp:";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const LIST_TIMEOUT_MS = 8_000;
const CALL_TIMEOUT_MS = 60_000;
const CATALOG_TTL_MS = 60_000;
const NEGATIVE_CATALOG_TTL_MS = 12_000;
const STDIO_IDLE_TTL_MS = 5 * 60_000;
const SIGKILL_ESCALATION_MS = 1_500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_CHARS = 500;
const MAX_RAW_STDERR_CHARS = 4_096;
const MAX_LIST_PAGES = 10;

const CLIENT_INFO = { name: "harpia", version: "1.0.0" } as const;

const POSIX_INHERITED_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TMPDIR",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

const WINDOWS_INHERITED_ENV = new Set([
  "PATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "PATHEXT",
  "COMSPEC",
  "HOMEDRIVE",
  "HOMEPATH",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
]);

interface JsonRpcResponse {
  readonly id?: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
}

interface RawExternalTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

interface CachedCatalog {
  readonly tools: ReadonlyArray<RawExternalTool>;
  readonly fetchedAt: number;
  readonly ttlMs: number;
}

interface HttpSessionState {
  readonly sessionId: string;
}

export interface ThreadBindingScope {
  readonly projectId: ProjectId;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
}

interface ThreadBinding {
  readonly credentialId: string;
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly scope: ThreadBindingScope | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function poolKey(serverName: string, fingerprint: string): string {
  return `${serverName}\0${fingerprint}`;
}

function serverFingerprint(server: ResolvedMcpServer): string {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ name: server.name, transport: server.transport }))
    .digest("hex");
}

function buildSafeStdioEnv(
  platform: NodeJS.Platform,
  hostEnv: NodeJS.ProcessEnv,
  serverEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const inherited: Record<string, string> = {};
  const isWindows = platform === "win32";
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue;
    if (isWindows) {
      if (WINDOWS_INHERITED_ENV.has(key.toUpperCase())) {
        inherited[key] = value;
      }
    } else if (POSIX_INHERITED_ENV.has(key) || key.startsWith("LC_") || key.startsWith("XDG_")) {
      inherited[key] = value;
    }
  }
  return { ...inherited, ...serverEnv };
}

function addSecretCandidates(secrets: Set<string>, raw: string | undefined): void {
  if (raw === undefined) return;
  const trimmed = raw.trim();
  if (trimmed.length >= 4) secrets.add(trimmed);
  const authMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
  if (authMatch?.[1] && authMatch[1].trim().length >= 4) {
    secrets.add(authMatch[1].trim());
  }
}

function collectSensitiveValues(
  transport: McpServerTransport,
  extra: ReadonlyArray<string | undefined> = [],
): ReadonlyArray<string> {
  const secrets = new Set<string>();
  const vars = transport.type === "stdio" ? transport.env : transport.headers;
  for (const entry of vars) {
    const lowerName = entry.name.toLowerCase();
    if (
      entry.sensitive ||
      lowerName === "authorization" ||
      lowerName === "proxy-authorization" ||
      lowerName.includes("token") ||
      lowerName.includes("secret") ||
      lowerName.includes("key")
    ) {
      addSecretCandidates(secrets, entry.value);
    }
  }
  if (transport.type === "http") {
    try {
      const parsed = new URL(transport.url);
      if (parsed.password) addSecretCandidates(secrets, parsed.password);
      for (const [param, value] of parsed.searchParams.entries()) {
        const lower = param.toLowerCase();
        if (lower.includes("key") || lower.includes("token") || lower.includes("secret")) {
          addSecretCandidates(secrets, value);
        }
      }
    } catch {
      // Malformed URL handled separately during request validation.
    }
  }
  for (const value of extra) {
    addSecretCandidates(secrets, value);
  }
  return [...secrets].toSorted((a, b) => b.length - a.length);
}

function scrubSecrets(text: string, secrets: ReadonlyArray<string>): string {
  let out = text;
  for (const secret of secrets) {
    out = out.replaceAll(secret, "[REDACTED]");
  }
  return out;
}

function trimError(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > MAX_ERROR_CHARS ? `${clean.slice(0, MAX_ERROR_CHARS)}…` : clean;
}

function sanitizeError(raw: string, secrets: ReadonlyArray<string>): string {
  return trimError(scrubSecrets(raw, secrets));
}

export function qualifyExternalToolName(serverName: string, toolName: string): string {
  return `${EXTERNAL_MCP_TOOL_PREFIX}${serverName}/${toolName}`;
}

export function isExternalToolName(name: string): boolean {
  return name.startsWith(EXTERNAL_MCP_TOOL_PREFIX);
}

export function parseExternalToolName(
  qualifiedName: string,
): { readonly serverName: string; readonly toolName: string } | undefined {
  if (!qualifiedName.startsWith(EXTERNAL_MCP_TOOL_PREFIX)) return undefined;
  const rest = qualifiedName.slice(EXTERNAL_MCP_TOOL_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  return {
    serverName: rest.slice(0, slash),
    toolName: rest.slice(slash + 1),
  };
}

export function resolveExternalTarget(
  servers: ReadonlyArray<ResolvedMcpServer>,
  qualifiedName: string,
): { readonly server: ResolvedMcpServer; readonly toolName: string } | undefined {
  const parsed = parseExternalToolName(qualifiedName);
  if (parsed === undefined) return undefined;
  const server = servers.find((candidate) => candidate.name === parsed.serverName);
  return server === undefined ? undefined : { server, toolName: parsed.toolName };
}

function normalizeInputSchema(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) {
    return {
      ...raw,
      type: "object",
      properties: isRecord(raw.properties) ? raw.properties : {},
    };
  }
  return { type: "object", properties: {} };
}

function extractRawTools(result: unknown): {
  readonly tools: ReadonlyArray<RawExternalTool>;
  readonly nextCursor?: string;
} {
  if (!isRecord(result) || !Array.isArray(result.tools)) {
    return { tools: [] };
  }
  const tools: RawExternalTool[] = [];
  for (const item of result.tools) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (name.length === 0) continue;
    const description =
      typeof item.description === "string" && item.description.trim().length > 0
        ? item.description.trim()
        : name;
    tools.push({
      name,
      description,
      inputSchema: normalizeInputSchema(item.inputSchema),
    });
  }
  const nextCursor =
    typeof result.nextCursor === "string" && result.nextCursor.length > 0
      ? result.nextCursor
      : undefined;
  return nextCursor === undefined ? { tools } : { tools, nextCursor };
}

function isJsonRpcResponse(parsed: unknown): parsed is JsonRpcResponse {
  return isRecord(parsed) && ("result" in parsed || "error" in parsed);
}

function parseSseEventBlock(
  block: string,
  expectedId: number | undefined,
): JsonRpcResponse | undefined {
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine.startsWith("data:")) continue;
    const value = rawLine.slice(5);
    dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  if (dataLines.length === 0) return undefined;
  const payload = dataLines.join("\n").trim();
  if (payload.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!isJsonRpcResponse(parsed)) return undefined;
    if (expectedId !== undefined && parsed.id !== undefined && parsed.id !== expectedId) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`MCP server response exceeded ${maxBytes} bytes.`);
    }
  }
  if (response.body === null) {
    return response.text();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`MCP server response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Incrementally reads an SSE response and returns as soon as the matching JSON-RPC response event
 * arrives, so servers that keep the SSE stream open never hang until timeout.
 */
async function readSseRpcResponse(
  response: Response,
  expectedId: number | undefined,
  maxBytes: number,
): Promise<JsonRpcResponse | undefined> {
  if (response.body === null) {
    const text = await response.text();
    let fallback: JsonRpcResponse | undefined;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const parsed = parseSseEventBlock(block, expectedId);
      if (parsed !== undefined) {
        if (expectedId !== undefined && parsed.id === expectedId) return parsed;
        fallback = parsed;
      }
    }
    return fallback;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let total = 0;
  let fallback: JsonRpcResponse | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`MCP server response exceeded ${maxBytes} bytes.`);
      }
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (match === null) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSseEventBlock(block, expectedId);
        if (parsed !== undefined) {
          if (expectedId === undefined || parsed.id === expectedId) {
            await reader.cancel().catch(() => undefined);
            return parsed;
          }
          fallback = parsed;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const parsed = parseSseEventBlock(buffer, expectedId);
      if (parsed !== undefined) return parsed;
    }
    return fallback;
  } finally {
    reader.releaseLock();
  }
}

async function readRpcResponse(
  response: Response,
  expectedId: number | undefined,
): Promise<JsonRpcResponse | undefined> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    return readSseRpcResponse(response, expectedId, MAX_BODY_BYTES);
  }
  const text = await readBoundedText(response, MAX_BODY_BYTES);
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isJsonRpcResponse(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function decodeBase64Block(raw: string): Uint8Array | undefined {
  let payload = raw.trim();
  const dataUriMatch = /^data:[^;,]+;base64,(.+)$/i.exec(payload);
  if (dataUriMatch?.[1] !== undefined) {
    payload = dataUriMatch[1];
  }
  const compact = payload.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0) return undefined;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return undefined;
  const buf = Buffer.from(compact, "base64");
  return buf.byteLength > 0 ? new Uint8Array(buf) : undefined;
}

function toCallToolResult(raw: unknown): McpSchema.CallToolResult {
  if (!isRecord(raw)) {
    return new McpSchema.CallToolResult({
      content: [{ type: "text", text: raw === undefined ? "" : JSON.stringify(raw) }],
    });
  }
  const content: Array<McpSchema.ContentBlock> = [];
  if (Array.isArray(raw.content)) {
    for (const block of raw.content) {
      if (!isRecord(block) || typeof block.type !== "string") continue;
      if (block.type === "text" && typeof block.text === "string") {
        content.push({ type: "text", text: block.text });
      } else if (
        block.type === "image" &&
        typeof block.data === "string" &&
        typeof block.mimeType === "string"
      ) {
        const decoded = decodeBase64Block(block.data);
        content.push(
          decoded !== undefined
            ? { type: "image", data: decoded, mimeType: block.mimeType }
            : { type: "text", text: JSON.stringify(block) },
        );
      } else if (
        block.type === "audio" &&
        typeof block.data === "string" &&
        typeof block.mimeType === "string"
      ) {
        const decoded = decodeBase64Block(block.data);
        content.push(
          decoded !== undefined
            ? { type: "audio", data: decoded, mimeType: block.mimeType }
            : { type: "text", text: JSON.stringify(block) },
        );
      } else {
        content.push({ type: "text", text: JSON.stringify(block) });
      }
    }
  }
  if (content.length === 0) {
    content.push({
      type: "text",
      text: isRecord(raw.structuredContent)
        ? JSON.stringify(raw.structuredContent)
        : JSON.stringify(raw),
    });
  }
  return new McpSchema.CallToolResult({
    content,
    ...(raw.isError === true ? { isError: true } : {}),
    ...(isRecord(raw.structuredContent) ? { structuredContent: raw.structuredContent } : {}),
  });
}

function errorCallToolResult(message: string): McpSchema.CallToolResult {
  return new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: message }],
  });
}

interface PendingStdioRpc {
  readonly resolve: (response: JsonRpcResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly abortCleanup?: () => void;
}

class PooledStdioMcpClient {
  readonly fingerprint: string;
  private readonly onClose: () => void;
  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingStdioRpc>();
  private readonly initPromise: Promise<void>;
  private nextId = 1;
  private stdoutBuf = "";
  private stderrBuf = "";
  private closed = false;
  private closing = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    fingerprint: string,
    platform: NodeJS.Platform,
    hostEnv: NodeJS.ProcessEnv,
    transport: Extract<McpServerTransport, { readonly type: "stdio" }>,
    onClose: () => void,
  ) {
    this.fingerprint = fingerprint;
    this.onClose = onClose;
    const childEnv = buildSafeStdioEnv(platform, hostEnv, mcpServerVariableRecord(transport.env));
    this.child = NodeChildProcess.spawn(transport.command, [...transport.args], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      const combined = this.stderrBuf + chunk;
      this.stderrBuf =
        combined.length > MAX_RAW_STDERR_CHARS
          ? combined.slice(combined.length - MAX_RAW_STDERR_CHARS)
          : combined;
    });
    this.child.on("error", (err) => {
      this.failAll(new Error(err.message));
      this.close();
    });
    this.child.on("exit", (code, signal) => {
      const detail = this.stderrBuf.trim();
      const reason =
        detail.length > 0
          ? detail
          : `MCP stdio server exited (${signal ?? `code ${code ?? "unknown"}`}).`;
      this.failAll(new Error(reason));
      this.markClosed();
    });

    this.initPromise = this.initialize().catch((error: unknown) => {
      this.close();
      throw error;
    });
    this.bumpIdleTimer();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
    }
    if (this.closed) return;
    // oxlint-disable-next-line effecttsgo/global-timers -- non-Effect child-process pool idle reaper with unref()
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.close();
      } else {
        this.bumpIdleTimer();
      }
    }, STDIO_IDLE_TTL_MS);
    this.idleTimer.unref();
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    if (Buffer.byteLength(this.stdoutBuf, "utf8") > MAX_BODY_BYTES) {
      this.failAll(new Error(`MCP stdio server output exceeded ${MAX_BODY_BYTES} bytes.`));
      this.close();
      return;
    }
    let newlineIndex = this.stdoutBuf.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.stdoutBuf.slice(0, newlineIndex).trim();
      this.stdoutBuf = this.stdoutBuf.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.handleLine(line);
      }
      newlineIndex = this.stdoutBuf.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isJsonRpcResponse(parsed) || typeof parsed.id !== "number") return;
    const entry = this.pending.get(parsed.id);
    if (entry === undefined) return;
    this.pending.delete(parsed.id);
    clearTimeout(entry.timer);
    entry.abortCleanup?.();
    entry.resolve(parsed as JsonRpcResponse);
  }

  private sendRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    if (this.closed) {
      return Promise.reject(new Error("MCP stdio server is closed."));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`MCP ${method} aborted.`));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const cleanupAndReject = (error: Error) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        abortCleanup?.();
        reject(error);
      };
      // oxlint-disable-next-line effecttsgo/global-timers -- per-RPC deadline timer inside non-Effect stdio transport
      const timer = setTimeout(() => {
        cleanupAndReject(new Error(`MCP ${method} timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      timer.unref();
      let abortCleanup: (() => void) | undefined;
      if (signal !== undefined) {
        const onAbort = () => cleanupAndReject(new Error(`MCP ${method} aborted.`));
        signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        ...(abortCleanup === undefined ? {} : { abortCleanup }),
      });
      try {
        const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
        this.child.stdin.write(frame, (err) => {
          if (err) {
            cleanupAndReject(new Error(err.message));
          }
        });
      } catch (err) {
        cleanupAndReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // Ignore write errors on closing pipes.
    }
  }

  private async initialize(): Promise<void> {
    const response = await this.sendRaw(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
      LIST_TIMEOUT_MS,
    );
    if (response.error) {
      throw new Error(response.error.message ?? "MCP initialize failed.");
    }
    if (!("result" in response)) {
      throw new Error("MCP initialize returned no result.");
    }
    this.sendNotification("notifications/initialized", {});
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    await this.initPromise;
    this.bumpIdleTimer();
    const response = await this.sendRaw(method, params, timeoutMs, signal);
    this.bumpIdleTimer();
    return response;
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.abortCleanup?.();
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.stdoutBuf = "";
    this.stderrBuf = "";
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.onClose();
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    const hadPid = this.child.pid !== undefined;
    this.markClosed();
    this.failAll(new Error("MCP stdio server closed."));
    try {
      this.child.stdin.end();
    } catch {
      // Ignore already-ended stdin.
    }
    if (hadPid && this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- bounded SIGKILL escalation after SIGTERM on pooled child
      const killTimer = setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // Ignore already-exited child.
          }
        }
      }, SIGKILL_ESCALATION_MS);
      killTimer.unref();
      this.child.once("exit", () => clearTimeout(killTimer));
    }
  }
}

interface HttpRequestOutcome {
  readonly httpStatus: number;
  readonly sessionId: string | undefined;
  readonly response: JsonRpcResponse | undefined;
  readonly error?: string;
}

async function httpMcpRequest(input: {
  readonly transport: Extract<McpServerTransport, { readonly type: "http" }>;
  readonly bearerToken: string | undefined;
  readonly sessionId: string | undefined;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<HttpRequestOutcome> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.transport.url);
  } catch {
    return { httpStatus: 0, sessionId: undefined, response: undefined, error: "Invalid MCP URL." };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      httpStatus: 0,
      sessionId: undefined,
      response: undefined,
      error: "Only http:// and https:// MCP servers are supported.",
    };
  }
  if (
    input.bearerToken !== undefined &&
    parsedUrl.protocol === "http:" &&
    !isLoopbackHost(parsedUrl.hostname)
  ) {
    return {
      httpStatus: 0,
      sessionId: undefined,
      response: undefined,
      error: "Refusing to send OAuth bearer token over plain HTTP to a non-loopback host.",
    };
  }

  const baseHeaders = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  for (const [key, value] of Object.entries(mcpServerVariableRecord(input.transport.headers))) {
    const lower = key.toLowerCase();
    if (lower === "mcp-session-id") continue;
    if (lower === "authorization" && input.bearerToken !== undefined) continue;
    baseHeaders.set(key, value);
  }
  if (input.bearerToken !== undefined) {
    baseHeaders.set("authorization", `Bearer ${input.bearerToken}`);
  }

  const makeSignal = () => {
    const timeout = AbortSignal.timeout(input.timeoutMs);
    return input.signal !== undefined ? AbortSignal.any([input.signal, timeout]) : timeout;
  };

  const post = async (body: Record<string, unknown>, sessionId: string | undefined) => {
    const headers = new Headers(baseHeaders);
    if (sessionId !== undefined) {
      headers.set("mcp-session-id", sessionId);
    }
    // oxlint-disable-next-line effecttsgo/global-fetch -- direct streaming fetch needed for incremental SSE cancellation and redirect:"error"
    return fetch(input.transport.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: makeSignal(),
    });
  };

  let sessionId = input.sessionId;
  if (sessionId === undefined) {
    const initRes = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
      },
      undefined,
    );
    if (initRes.status === 401 || initRes.status === 403) {
      await initRes.body?.cancel().catch(() => undefined);
      return {
        httpStatus: initRes.status,
        sessionId: undefined,
        response: undefined,
        error: `Authentication required (HTTP ${initRes.status}).`,
      };
    }
    if (!initRes.ok) {
      await initRes.body?.cancel().catch(() => undefined);
      return {
        httpStatus: initRes.status,
        sessionId: undefined,
        response: undefined,
        error: `MCP initialize failed with HTTP ${initRes.status}.`,
      };
    }
    sessionId = initRes.headers.get("mcp-session-id") ?? undefined;
    const initRpc = await readRpcResponse(initRes, 1);
    if (initRpc?.error) {
      return {
        httpStatus: initRes.status,
        sessionId: undefined,
        response: initRpc,
        error: initRpc.error.message ?? "MCP initialize failed.",
      };
    }
    if (initRpc === undefined || !("result" in initRpc)) {
      return {
        httpStatus: initRes.status,
        sessionId: undefined,
        response: undefined,
        error: "MCP server returned an invalid initialize response.",
      };
    }
    const notifRes = await post(
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      sessionId,
    ).catch(() => undefined);
    await notifRes?.body?.cancel().catch(() => undefined);
  }

  const rpcId = 2;
  const callRes = await post(
    { jsonrpc: "2.0", id: rpcId, method: input.method, params: input.params },
    sessionId,
  );
  const nextSessionId = callRes.headers.get("mcp-session-id") ?? sessionId;
  if (callRes.status === 401 || callRes.status === 403) {
    await callRes.body?.cancel().catch(() => undefined);
    return {
      httpStatus: callRes.status,
      sessionId: undefined,
      response: undefined,
      error: `Authentication required (HTTP ${callRes.status}).`,
    };
  }
  if (!callRes.ok) {
    await callRes.body?.cancel().catch(() => undefined);
    return {
      httpStatus: callRes.status,
      sessionId: nextSessionId,
      response: undefined,
      error: `MCP ${input.method} failed with HTTP ${callRes.status}.`,
    };
  }
  const rpc = await readRpcResponse(callRes, rpcId);
  if (rpc?.error) {
    return {
      httpStatus: callRes.status,
      sessionId: nextSessionId,
      response: rpc,
      error: rpc.error.message ?? `MCP ${input.method} failed.`,
    };
  }
  if (rpc === undefined || !("result" in rpc)) {
    return {
      httpStatus: callRes.status,
      sessionId: nextSessionId,
      response: undefined,
      error: `MCP server returned an invalid ${input.method} response.`,
    };
  }
  return { httpStatus: callRes.status, sessionId: nextSessionId, response: rpc };
}

function collectServerConfigSnapshots(settings: ServerSettingsValue): Map<string, string> {
  const snapshots = new Map<string, Array<string>>();
  for (const [name, config] of Object.entries(settings.mcpServers)) {
    snapshots.set(name, [`env:${JSON.stringify(config)}`]);
  }
  for (const [projectId, override] of Object.entries(settings.projectSettingsOverrides)) {
    for (const [name, config] of Object.entries(override.mcpServers ?? {})) {
      const list = snapshots.get(name) ?? [];
      list.push(`proj:${projectId}:${JSON.stringify(config)}`);
      snapshots.set(name, list);
    }
  }
  return new Map(
    [...snapshots.entries()].map(([name, entries]) => [name, entries.toSorted().join("\n")]),
  );
}

export class ExternalMcpHub extends Context.Service<
  ExternalMcpHub,
  {
    /** Binds a thread + credential to its configured external MCP servers for progressive disclosure. */
    readonly bindThread: (
      threadId: ThreadId,
      credentialId: string,
      servers: ReadonlyArray<ResolvedMcpServer>,
      scope?: ThreadBindingScope,
    ) => Effect.Effect<void>;
    readonly unbindThread: (threadId: ThreadId) => Effect.Effect<void>;
    /** Removes every thread binding owned by a detached or revoked provider credential. */
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
    /** Discovers tools across external MCP servers bound to the thread (cached + coalesced). */
    readonly listToolsForThread: (
      threadId: ThreadId,
      credentialId: string,
      options?: { readonly serverName?: string },
    ) => Effect.Effect<ReadonlyArray<SearchableTool>>;
    /** Dispatches an `ext:<server>/<tool>` invocation to the thread's bound external server. */
    readonly callTool: (
      threadId: ThreadId,
      credentialId: string,
      qualifiedName: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.InvalidParams>;
    /** Clears cached catalogs, HTTP sessions, and pooled stdio processes for a server name. */
    readonly invalidateServer: (serverName: string) => Effect.Effect<void>;
    readonly invalidateAll: Effect.Effect<void>;
  }
>()("harpia/mcp/ExternalMcpHub") {}

const make = Effect.gen(function* () {
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const hostPlatform = Option.getOrElse(
    yield* Effect.serviceOption(HostProcess.Platform),
    () => "linux" as NodeJS.Platform,
  );
  const hostEnv = Option.getOrElse(
    yield* Effect.serviceOption(HostProcess.Environment),
    () => ({}) as NodeJS.ProcessEnv,
  );
  const threadBindings = new Map<ThreadId, ThreadBinding>();
  const catalogCache = new Map<string, CachedCatalog>();
  const inFlightCatalog = new Map<string, Promise<ReadonlyArray<RawExternalTool>>>();
  const stdioPool = new Map<string, PooledStdioMcpClient>();
  const httpSessions = new Map<string, HttpSessionState>();

  const closeAllStdio = () => {
    for (const client of stdioPool.values()) {
      client.close();
    }
    stdioPool.clear();
  };

  const invalidateServerSync = (serverName: string) => {
    const prefix = `${serverName}\0`;
    for (const key of catalogCache.keys()) {
      if (key.startsWith(prefix)) catalogCache.delete(key);
    }
    for (const key of inFlightCatalog.keys()) {
      if (key.startsWith(prefix)) inFlightCatalog.delete(key);
    }
    for (const key of httpSessions.keys()) {
      if (key.startsWith(prefix)) httpSessions.delete(key);
    }
    for (const [key, client] of stdioPool.entries()) {
      if (key.startsWith(prefix)) {
        stdioPool.delete(key);
        client.close();
      }
    }
  };

  const invalidateAllSync = () => {
    catalogCache.clear();
    inFlightCatalog.clear();
    httpSessions.clear();
    closeAllStdio();
  };

  // Watch live ServerSettings mutations so removed/edited MCP servers or turning off
  // progressive disclosure immediately tears down stale stdio pools and caches.
  if (Option.isSome(serverSettings)) {
    const initial = yield* serverSettings.value.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    let prevProgressive = initial?.mcpProgressiveDisclosure ?? true;
    let prevSnapshots = initial ? collectServerConfigSnapshots(initial) : new Map<string, string>();
    yield* serverSettings.value.streamChanges.pipe(
      Stream.runForEach((next) =>
        Effect.sync(() => {
          const nextProgressive = next.mcpProgressiveDisclosure;
          const nextSnapshots = collectServerConfigSnapshots(next);
          if (prevProgressive && !nextProgressive) {
            invalidateAllSync();
          } else {
            const touched = new Set<string>([...prevSnapshots.keys(), ...nextSnapshots.keys()]);
            for (const name of touched) {
              if (prevSnapshots.get(name) !== nextSnapshots.get(name)) {
                invalidateServerSync(name);
              }
            }
          }
          prevProgressive = nextProgressive;
          prevSnapshots = nextSnapshots;
        }),
      ),
      Effect.forkScoped,
    );
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      invalidateAllSync();
      threadBindings.clear();
    }),
  );

  const liveBoundServers = Effect.fn("ExternalMcpHub.liveBoundServers")(function* (
    threadId: ThreadId,
    credentialId: string,
  ): Effect.fn.Return<ReadonlyArray<ResolvedMcpServer> | undefined> {
    const binding = threadBindings.get(threadId);
    if (binding === undefined || binding.credentialId !== credentialId) {
      return undefined;
    }
    if (Option.isNone(serverSettings)) {
      return binding.servers;
    }
    const current = yield* serverSettings.value.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (current === undefined) {
      return binding.servers;
    }
    if (!current.mcpProgressiveDisclosure) {
      return [];
    }
    if (binding.scope === undefined) {
      return binding.servers;
    }
    const allowedNames = new Set(
      resolveAgentTools(current, binding.scope.projectId, binding.scope.toolOverrides).servers.map(
        (server) => server.name,
      ),
    );
    return binding.servers.filter((server) => allowedNames.has(server.name));
  });

  const getOrCreateStdio = (
    key: string,
    fingerprint: string,
    transport: Extract<McpServerTransport, { readonly type: "stdio" }>,
  ): PooledStdioMcpClient => {
    const existing = stdioPool.get(key);
    if (existing !== undefined && !existing.isClosed) {
      return existing;
    }
    existing?.close();
    const client = new PooledStdioMcpClient(fingerprint, hostPlatform, hostEnv, transport, () => {
      if (stdioPool.get(key) === client) {
        stdioPool.delete(key);
      }
    });
    stdioPool.set(key, client);
    return client;
  };

  const requestServer = Effect.fn("ExternalMcpHub.requestServer")(function* (
    server: ResolvedMcpServer,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Effect.fn.Return<{
    readonly response: JsonRpcResponse | undefined;
    readonly error?: string;
    readonly authRequired?: boolean;
  }> {
    const fingerprint = serverFingerprint(server);
    const key = poolKey(server.name, fingerprint);
    const extraSecrets: Array<string | undefined> = [];

    if (server.transport.type === "stdio") {
      const stdioTransport = server.transport;
      const secrets = collectSensitiveValues(stdioTransport);
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const client = getOrCreateStdio(key, fingerprint, stdioTransport);
          const response = await client.request(method, params, timeoutMs, signal);
          if (response.error) {
            return {
              response,
              error: sanitizeError(response.error.message ?? `MCP ${method} failed.`, secrets),
            };
          }
          return { response };
        },
        catch: (cause) =>
          sanitizeError(cause instanceof Error ? cause.message : String(cause), secrets),
      }).pipe(Effect.catch((message) => Effect.succeed({ response: undefined, error: message })));
    }

    const httpTransport = server.transport;
    let token = Option.isSome(oauth) ? yield* oauth.value.accessToken(server) : undefined;
    extraSecrets.push(token);
    const cachedSession = httpSessions.get(key);
    let sessionId = cachedSession?.sessionId;

    const runHttp = (bearer: string | undefined, sid: string | undefined) =>
      Effect.tryPromise({
        try: (signal) =>
          httpMcpRequest({
            transport: httpTransport,
            bearerToken: bearer,
            sessionId: sid,
            method,
            params,
            timeoutMs,
            signal,
          }),
        catch: (cause) =>
          cause instanceof Error ? cause.message : "External MCP HTTP request failed.",
      });

    let outcome = yield* runHttp(token, sessionId).pipe(
      Effect.catch((error) =>
        Effect.succeed({ httpStatus: 0, sessionId: undefined, response: undefined, error }),
      ),
    );

    // Retry once with fresh session if the cached session id expired (404 / 400).
    if (sessionId !== undefined && (outcome.httpStatus === 404 || outcome.httpStatus === 400)) {
      httpSessions.delete(key);
      sessionId = undefined;
      outcome = yield* runHttp(token, undefined).pipe(
        Effect.catch((error) =>
          Effect.succeed({ httpStatus: 0, sessionId: undefined, response: undefined, error }),
        ),
      );
    }

    // Retry once after refreshing OAuth token on 401.
    if (outcome.httpStatus === 401 && token !== undefined && Option.isSome(oauth)) {
      const refreshed = yield* oauth.value.accessToken(server, token);
      extraSecrets.push(refreshed);
      if (refreshed !== undefined && refreshed !== token) {
        token = refreshed;
        httpSessions.delete(key);
        outcome = yield* runHttp(token, undefined).pipe(
          Effect.catch((error) =>
            Effect.succeed({ httpStatus: 0, sessionId: undefined, response: undefined, error }),
          ),
        );
      }
    }

    if (outcome.sessionId !== undefined) {
      httpSessions.set(key, { sessionId: outcome.sessionId });
    } else if (outcome.httpStatus === 401 || outcome.httpStatus === 403) {
      httpSessions.delete(key);
    }

    const secrets = collectSensitiveValues(httpTransport, extraSecrets);
    const scrubbedError =
      outcome.error === undefined ? undefined : sanitizeError(outcome.error, secrets);
    return {
      response: outcome.response,
      ...(scrubbedError === undefined ? {} : { error: scrubbedError }),
      ...(outcome.httpStatus === 401 || outcome.httpStatus === 403 ? { authRequired: true } : {}),
    };
  });

  const fetchServerToolsUncached = Effect.fn("ExternalMcpHub.fetchServerToolsUncached")(function* (
    server: ResolvedMcpServer,
    key: string,
    previous: CachedCatalog | undefined,
    isCurrent: () => boolean,
  ): Effect.fn.Return<ReadonlyArray<RawExternalTool>> {
    const collected: RawExternalTool[] = [];
    const seen = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let partialFailure = false;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = yield* requestServer(
        server,
        "tools/list",
        cursor === undefined ? {} : { cursor },
        LIST_TIMEOUT_MS,
      );
      if (result.error !== undefined || result.response === undefined) {
        const failedAt = yield* Clock.currentTimeMillis;
        if (page === 0) {
          const fallbackTools = previous?.tools ?? [];
          if (isCurrent()) {
            catalogCache.set(key, {
              tools: fallbackTools,
              fetchedAt: failedAt,
              ttlMs: NEGATIVE_CATALOG_TTL_MS,
            });
          }
          return fallbackTools;
        }
        partialFailure = true;
        break;
      }
      const extracted = extractRawTools(result.response.result);
      for (const tool of extracted.tools) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        collected.push(tool);
      }
      if (extracted.nextCursor === undefined || seenCursors.has(extracted.nextCursor)) break;
      seenCursors.add(extracted.nextCursor);
      cursor = extracted.nextCursor;
    }
    const fetchedAt = yield* Clock.currentTimeMillis;
    if (partialFailure && previous !== undefined && previous.tools.length >= collected.length) {
      if (isCurrent()) {
        catalogCache.set(key, {
          tools: previous.tools,
          fetchedAt,
          ttlMs: NEGATIVE_CATALOG_TTL_MS,
        });
      }
      return previous.tools;
    }
    if (isCurrent()) {
      catalogCache.set(key, {
        tools: collected,
        fetchedAt,
        ttlMs: partialFailure ? NEGATIVE_CATALOG_TTL_MS : CATALOG_TTL_MS,
      });
    }
    return collected;
  });

  const fetchServerTools = Effect.fn("ExternalMcpHub.fetchServerTools")(function* (
    server: ResolvedMcpServer,
  ): Effect.fn.Return<ReadonlyArray<RawExternalTool>> {
    const fingerprint = serverFingerprint(server);
    const key = poolKey(server.name, fingerprint);
    const now = yield* Clock.currentTimeMillis;
    const cached = catalogCache.get(key);
    if (cached !== undefined && now - cached.fetchedAt < cached.ttlMs) {
      return cached.tools;
    }
    const existingInFlight = inFlightCatalog.get(key);
    if (existingInFlight !== undefined) {
      return yield* Effect.promise(() => existingInFlight);
    }
    let resolveInFlight!: (tools: ReadonlyArray<RawExternalTool>) => void;
    const deferred = new Promise<ReadonlyArray<RawExternalTool>>((resolve) => {
      resolveInFlight = resolve;
    });
    inFlightCatalog.set(key, deferred);
    return yield* fetchServerToolsUncached(
      server,
      key,
      cached,
      () => inFlightCatalog.get(key) === deferred,
    ).pipe(
      Effect.tap((tools) =>
        Effect.sync(() => {
          resolveInFlight(tools);
        }),
      ),
      Effect.onError(() =>
        Effect.sync(() => {
          resolveInFlight(cached?.tools ?? []);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (inFlightCatalog.get(key) === deferred) {
            inFlightCatalog.delete(key);
          }
        }),
      ),
    );
  });

  return ExternalMcpHub.of({
    bindThread: Effect.fn("ExternalMcpHub.bindThread")(
      function* (threadId, credentialId, servers, scope) {
        yield* Effect.sync(() => {
          if (servers.length === 0) {
            threadBindings.delete(threadId);
          } else {
            threadBindings.set(threadId, { credentialId, servers, scope });
          }
        });
      },
    ),

    unbindThread: Effect.fn("ExternalMcpHub.unbindThread")(function* (threadId) {
      yield* Effect.sync(() => {
        threadBindings.delete(threadId);
      });
    }),

    revokeCredential: Effect.fn("ExternalMcpHub.revokeCredential")(function* (credentialId) {
      yield* Effect.sync(() => {
        for (const [threadId, binding] of threadBindings.entries()) {
          if (binding.credentialId === credentialId) {
            threadBindings.delete(threadId);
          }
        }
      });
    }),

    listToolsForThread: Effect.fn("ExternalMcpHub.listToolsForThread")(
      function* (threadId, credentialId, options) {
        const bound = yield* liveBoundServers(threadId, credentialId);
        if (bound === undefined || bound.length === 0) return [];
        const servers =
          options?.serverName === undefined
            ? bound
            : bound.filter(
                (server) => server.name.toLowerCase() === options.serverName?.toLowerCase(),
              );
        if (servers.length === 0) return [];
        const perServer = yield* Effect.forEach(
          servers,
          (server) =>
            fetchServerTools(server).pipe(
              Effect.map((tools): ReadonlyArray<SearchableTool> =>
                tools.map((tool) => ({
                  name: qualifyExternalToolName(server.name, tool.name),
                  description: `[MCP: ${server.name}] ${tool.description}`,
                  inputSchema: tool.inputSchema,
                  category: `${EXTERNAL_MCP_CATEGORY_PREFIX}${server.name}`,
                  isEnabled: () => true,
                })),
              ),
              Effect.orElseSucceed((): ReadonlyArray<SearchableTool> => []),
            ),
          { concurrency: 4 },
        );
        return perServer.flat();
      },
    ),

    callTool: Effect.fn("ExternalMcpHub.callTool")(
      function* (threadId, credentialId, qualifiedName, args) {
        const servers = yield* liveBoundServers(threadId, credentialId);
        if (servers === undefined || servers.length === 0) {
          return yield* new McpSchema.InvalidParams({
            message: `External MCP tool '${qualifiedName}' is not available in this thread.`,
          });
        }
        const target = resolveExternalTarget(servers, qualifiedName);
        if (target === undefined) {
          return yield* new McpSchema.InvalidParams({
            message: `External MCP tool '${qualifiedName}' is not bound to this thread.`,
          });
        }
        const result = yield* requestServer(
          target.server,
          "tools/call",
          { name: target.toolName, arguments: args },
          CALL_TIMEOUT_MS,
        );
        if (result.authRequired) {
          return errorCallToolResult(
            `External MCP server '${target.server.name}' requires sign-in. Open Settings → MCP to authenticate it.`,
          );
        }
        if (result.error !== undefined || result.response === undefined) {
          return errorCallToolResult(
            `External MCP tool '${target.server.name}/${target.toolName}' failed: ${result.error ?? "No response from server."}`,
          );
        }
        return toCallToolResult(result.response.result);
      },
    ),

    invalidateServer: Effect.fn("ExternalMcpHub.invalidateServer")(function* (serverName) {
      yield* Effect.sync(() => invalidateServerSync(serverName));
    }),

    invalidateAll: Effect.sync(invalidateAllSync),
  });
});

export const layer = Layer.effect(ExternalMcpHub, make);
