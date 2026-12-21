// oxlint-disable effecttsgo/node-builtin-import -- tail-reads workflow logs and realpaths script files outside Effect FileSystem.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { AcpToolCallState } from "@harpia/provider-acp/server/runtimeModel";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";

export type AntigravityWorkflowPhaseStatus = "pending" | "running" | "done" | "failed";
export type AntigravityWorkflowState = "running" | "completed" | "failed";
export type AntigravityWorkflowAgentState = "working" | "done" | "failed" | "cancelled";

export interface AntigravityWorkflowAgent {
  readonly id: string;
  readonly role: string;
  readonly agentType: string;
  readonly state: AntigravityWorkflowAgentState;
  readonly conversationId?: string;
  readonly result?: string;
  readonly phase?: string;
}

export interface AntigravityWorkflowPhase {
  readonly name: string;
  readonly status: AntigravityWorkflowPhaseStatus;
  readonly logs: ReadonlyArray<string>;
  readonly agents: ReadonlyArray<AntigravityWorkflowAgent>;
}

export interface AntigravityWorkflowParsedLog {
  readonly currentPhase?: string;
  readonly phases: ReadonlyArray<AntigravityWorkflowPhase>;
  readonly agents: ReadonlyArray<AntigravityWorkflowAgent>;
  readonly logs: ReadonlyArray<string>;
  readonly output?: string;
}

export interface AntigravityWorkflowSnapshot {
  readonly callId: string;
  readonly conversationId?: string;
  readonly stepIndex?: number;
  readonly description: string;
  readonly state: AntigravityWorkflowState;
  readonly startedAt?: string;
  readonly settledAt?: string;
  readonly durationSeconds?: number;
  readonly currentPhase?: string;
  readonly phases: ReadonlyArray<AntigravityWorkflowPhase>;
  readonly agents: ReadonlyArray<AntigravityWorkflowAgent>;
  readonly logs: ReadonlyArray<string>;
  readonly output?: string;
  readonly logPath?: string;
}

export interface AntigravityWorkflowTerminalState {
  readonly isCompleted: boolean;
  readonly isFailed: boolean;
}

export interface BuildAntigravityWorkflowSnapshotParams {
  readonly toolCall: Pick<AcpToolCallState, "toolCallId" | "status" | "title" | "data">;
  readonly conversationId?: string;
  readonly stepIndex?: number;
  readonly logContent?: string;
  readonly declaredPhases?: ReadonlyArray<string>;
  readonly logPath?: string;
  readonly startedAt?: string;
  readonly settledAt?: string;
  readonly durationSeconds?: number;
}

export interface AntigravityWorkflowLogWatcherParams {
  readonly scope: Scope.Scope;
  readonly logPath?: string | undefined;
  readonly getLogPath?: (() => string | undefined) | undefined;
  readonly discoverLogPath?: (() => Promise<string | undefined>) | undefined;
  readonly onLogPathDiscovered?: ((logPath: string) => void) | undefined;
  readonly dataDir?: string;
  readonly callId: string;
  readonly conversationId?: string;
  readonly stepIndex?: number;
  readonly getDescription: () => string;
  readonly getDeclaredPhases: () => ReadonlyArray<string>;
  readonly startedAt?: string;
  readonly onSnapshot: (
    snapshot: AntigravityWorkflowSnapshot,
    logContent?: string,
  ) => Effect.Effect<void>;
  readonly onTimeout?: (() => Effect.Effect<void>) | undefined;
  readonly activePollMs?: number;
  readonly idlePollMs?: number;
  readonly maxWatchMs?: number;
}

export interface DiscoverAntigravityWorkflowLogPathParams {
  readonly dataDir?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly startedAtMs: number;
  readonly description?: string | undefined;
  readonly claimedPaths?: ReadonlySet<string> | undefined;
}

export interface AntigravityWorkflowLogWatcherHandle {
  readonly stop: Effect.Effect<void>;
}

const MAX_SCRIPT_BYTES = 64 * 1024;
const MAX_WORKFLOW_LOG_BYTES = 512 * 1024;
const MAX_RETAINED_LOGS = 200;
const MAX_WORKFLOW_PHASES = 64;
const MAX_WORKFLOW_AGENTS = 200;
const MAX_WORKFLOW_OUTPUT_CHARS = 16_384;
const MAX_RESULT_PREVIEW_CHARS = 1024;
const DEFAULT_ACTIVE_POLL_MS = 200;
const DEFAULT_IDLE_POLL_MS = 500;
const IDLE_BACKOFF_POLLS = 5;
const DEFAULT_MAX_WATCH_MS = 60 * 60 * 1000;
const TRANSCRIPT_POLL_INTERVAL_MS = 2_000;
const MAX_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const WORKFLOW_HEAD_PROBE_BYTES = 8 * 1024;

const WORKFLOW_TITLE_PATTERN = /^(?:Run(?:ning)?\s+)?run_workflow\??$/i;
const WORKFLOW_LOG_URL_PATTERN = /\b(?:Task logs are available at|Log):\s*(file:\/\/[^\s"'<>]+)/i;
const WORKFLOW_BACKGROUND_TEXT_PATTERN =
  /running as a background task|Task logs are available at:\s*file:\/\//i;
const WORKFLOW_TASK_FILE_PATTERN = /^task-.*\.log$/i;
const STEP_INDEX_FROM_ID_PATTERN = /(?:agy-step-|trajectory:|step[_:-])(\d+)$/i;
const STEP_INDEX_FROM_TEXT_PATTERN =
  /(?:task id:\s*[^\s]+\/task-|\/tasks\/task-|\btask-)(\d+)(?:\.log\b|\b)/i;

function readMetaObject(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isMcpMeta(meta: Record<string, unknown> | undefined): boolean {
  return meta?.is_mcp_tool_call === true;
}

function metaToolName(meta: Record<string, unknown> | undefined): string | undefined {
  if (meta === undefined) return undefined;
  for (const key of ["toolName", "tool_name", "tool", "name"]) {
    const value = meta[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function hasWorkflowMarker(meta: Record<string, unknown> | undefined): boolean {
  const agy = readMetaObject(meta?.antigravity);
  return agy?.workflow === true;
}

/** Matches native Antigravity `run_workflow` tool calls before and after title normalization. */
export function isAntigravityWorkflowToolCall(
  toolCall: Pick<AcpToolCallState, "title" | "kind" | "data">,
): boolean {
  if (toolCall.kind !== undefined && toolCall.kind !== "other") {
    return false;
  }
  const meta = readMetaObject(toolCall.data.meta ?? toolCall.data._meta);
  if (isMcpMeta(meta)) {
    return false;
  }
  if (hasWorkflowMarker(meta)) {
    return true;
  }
  if (metaToolName(meta) === "run_workflow") {
    return true;
  }
  if (typeof toolCall.title === "string" && WORKFLOW_TITLE_PATTERN.test(toolCall.title.trim())) {
    return true;
  }
  return (
    typeof toolCall.data.title === "string" &&
    WORKFLOW_TITLE_PATTERN.test(toolCall.data.title.trim())
  );
}

/** Matches raw ACP session updates for native `run_workflow` calls. */
export function isAntigravityWorkflowUpdate(update: {
  readonly title?: string | null;
  readonly kind?: string | null;
  readonly _meta?: unknown;
}): boolean {
  if (update.kind !== undefined && update.kind !== null && update.kind !== "other") {
    return false;
  }
  const meta = readMetaObject(update._meta);
  if (isMcpMeta(meta)) {
    return false;
  }
  if (hasWorkflowMarker(meta) || metaToolName(meta) === "run_workflow") {
    return true;
  }
  return typeof update.title === "string" && WORKFLOW_TITLE_PATTERN.test(update.title.trim());
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

export function extractAntigravityWorkflowStepIndex(
  toolCallId: string,
  rawInput?: unknown,
  rawOutput?: unknown,
  meta?: unknown,
  content?: unknown,
): number | undefined {
  for (const source of [meta, rawOutput, rawInput]) {
    const record = readMetaObject(source);
    if (record === undefined) continue;
    const direct =
      parsePositiveInt(record.stepIndex) ??
      parsePositiveInt(record.step_index) ??
      parsePositiveInt(record.StepIndex);
    if (direct !== undefined) return direct;
  }
  const match = STEP_INDEX_FROM_ID_PATTERN.exec(toolCallId.trim());
  if (match?.[1] !== undefined) {
    return parsePositiveInt(match[1]);
  }
  const texts: Array<string> = [];
  collectRawOutputTexts(rawOutput, texts);
  if (content !== undefined) {
    collectContentTexts(content, texts);
  }
  for (const text of texts) {
    const textMatch = STEP_INDEX_FROM_TEXT_PATTERN.exec(text);
    if (textMatch?.[1] !== undefined) {
      return parsePositiveInt(textMatch[1]);
    }
  }
  return undefined;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * Statically extracts declared `phase(...)` names from a Python workflow script,
 * supporting single-line and multi-line calls, positional or keyword (`name=`/`title=`/`label=`)
 * args, and `f`/`r`/`u` string prefixes while ignoring `#` comment lines.
 */
export function extractDeclaredWorkflowPhasesFromScript(script: string): Array<string> {
  const uncommented = script
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith("#") ? "" : line))
    .join("\n");

  const phases: Array<string> = [];
  const seen = new Set<string>();
  const needle = "phase(";
  let cursor = 0;

  while (cursor < uncommented.length) {
    const abs = uncommented.indexOf(needle, cursor);
    if (abs === -1) break;
    if (abs > 0 && isIdentChar(uncommented[abs - 1])) {
      cursor = abs + needle.length;
      continue;
    }
    const afterStart = abs + needle.length;
    let rest = uncommented.slice(afterStart).trimStart();

    for (const kw of ["name", "title", "label"]) {
      if (rest.startsWith(kw)) {
        const afterKw = rest.slice(kw.length).trimStart();
        if (afterKw.startsWith("=")) {
          rest = afterKw.slice(1).trimStart();
          break;
        }
      }
    }

    while (rest.length > 1) {
      const first = rest[0];
      const next = rest[1];
      if (
        (first === "f" ||
          first === "F" ||
          first === "r" ||
          first === "R" ||
          first === "u" ||
          first === "U") &&
        (next === '"' ||
          next === "'" ||
          next === "f" ||
          next === "F" ||
          next === "r" ||
          next === "R")
      ) {
        rest = rest.slice(1);
        continue;
      }
      break;
    }

    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      const inner = rest.slice(1);
      let endIdx = -1;
      let escaped = false;
      for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === quote) {
          endIdx = i;
          break;
        }
      }
      if (endIdx !== -1) {
        const rawName = inner.slice(0, endIdx).trim();
        // Skip f-string interpolation templates so they never stick as permanently pending.
        if (rawName.length > 0 && !rawName.includes("{")) {
          const unescaped = rawName.replaceAll('\\"', '"').replaceAll("\\'", "'");
          if (unescaped.length > 0 && !seen.has(unescaped)) {
            seen.add(unescaped);
            phases.push(unescaped);
          }
        }
      }
    }

    cursor = afterStart;
  }

  return phases;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

async function openRegularFileNonBlocking(
  filePath: string,
): Promise<{ readonly handle: NodeFSP.FileHandle; readonly stat: NodeFS.Stats } | undefined> {
  const nonBlockFlag = NodeFS.constants.O_NONBLOCK;
  if (typeof nonBlockFlag !== "number") {
    const preStat = await NodeFSP.lstat(filePath).catch(() => undefined);
    if (preStat === undefined || !preStat.isFile()) return undefined;
    const handle = await NodeFSP.open(filePath, "r").catch(() => undefined);
    if (handle === undefined) return undefined;
    const stat = await handle.stat().catch(() => undefined);
    if (stat === undefined || !stat.isFile()) {
      await handle.close().catch(() => undefined);
      return undefined;
    }
    return { handle, stat };
  }
  const flags = NodeFS.constants.O_RDONLY | nonBlockFlag | (NodeFS.constants.O_NOFOLLOW ?? 0);
  const handle = await NodeFSP.open(filePath, flags).catch(() => undefined);
  if (handle === undefined) return undefined;
  const stat = await handle.stat().catch(() => undefined);
  if (stat === undefined || !stat.isFile()) {
    await handle.close().catch(() => undefined);
    return undefined;
  }
  return { handle, stat };
}

async function readBoundedFileText(
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  const opened = await openRegularFileNonBlocking(filePath);
  if (opened === undefined) return undefined;
  const { handle, stat } = opened;
  try {
    const toRead = Math.min(stat.size, maxBytes);
    if (toRead <= 0) return "";
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readSafeWorkflowScript(
  scriptPath: string,
  cwd?: string,
  dataDir?: string,
  conversationId?: string,
): Promise<string | undefined> {
  const trimmed = scriptPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;

  const fullPath = NodePath.isAbsolute(trimmed)
    ? trimmed
    : cwd !== undefined && cwd.trim().length > 0
      ? NodePath.resolve(cwd, trimmed)
      : undefined;
  if (fullPath === undefined) return undefined;

  const canonicalTarget = await NodeFSP.realpath(fullPath).catch(() => undefined);
  if (canonicalTarget === undefined) return undefined;

  const candidateRoots: Array<string> = [];
  if (cwd !== undefined && cwd.trim().length > 0) {
    candidateRoots.push(cwd.trim());
  }
  if (dataDir !== undefined && dataDir.trim().length > 0) {
    if (conversationId === undefined) {
      candidateRoots.push(NodePath.join(dataDir.trim(), "brain"));
    } else if (isSafeConversationId(conversationId)) {
      candidateRoots.push(NodePath.join(dataDir.trim(), "brain", conversationId.trim()));
    }
  }

  const allowedRoots: Array<string> = [];
  for (const root of candidateRoots) {
    const canonicalRoot = await NodeFSP.realpath(root).catch(() => undefined);
    if (canonicalRoot !== undefined) {
      allowedRoots.push(canonicalRoot);
    }
  }
  if (!allowedRoots.some((root) => isWithinRoot(canonicalTarget, root))) {
    return undefined;
  }
  return readBoundedFileText(canonicalTarget, MAX_SCRIPT_BYTES);
}

/**
 * Extracts declared workflow phases from `rawInput.Script`, or safely reads `rawInput.ScriptPath`
 * (bounded to 64KB and constrained within `cwd` or `dataDir/brain`).
 */
export const extractDeclaredWorkflowPhases = Effect.fn(
  "AntigravityWorkflow.extractDeclaredWorkflowPhases",
)(function* (
  rawInput: unknown,
  cwd?: string,
  dataDir?: string,
  conversationId?: string,
): Effect.fn.Return<Array<string>> {
  const input = readMetaObject(rawInput);
  if (input === undefined) return [];

  const script =
    typeof input.Script === "string"
      ? input.Script
      : typeof input.script === "string"
        ? input.script
        : undefined;
  if (script !== undefined && script.trim().length > 0) {
    return extractDeclaredWorkflowPhasesFromScript(script);
  }

  const scriptPath =
    typeof input.ScriptPath === "string"
      ? input.ScriptPath
      : typeof input.scriptPath === "string"
        ? input.scriptPath
        : typeof input.script_path === "string"
          ? input.script_path
          : undefined;
  if (scriptPath === undefined || scriptPath.trim().length === 0) {
    return [];
  }

  const content = yield* Effect.promise(() =>
    readSafeWorkflowScript(scriptPath, cwd, dataDir, conversationId),
  );
  return content === undefined ? [] : extractDeclaredWorkflowPhasesFromScript(content);
});

function parseSafeFileUrl(rawUrl: string): string | undefined {
  if (!/^file:\/\//i.test(rawUrl)) return undefined;
  const rawAfterScheme = rawUrl.slice("file://".length);
  const decodedRaw = (() => {
    try {
      return decodeURIComponent(rawAfterScheme);
    } catch {
      return undefined;
    }
  })();
  if (
    decodedRaw === undefined ||
    decodedRaw.includes("\0") ||
    decodedRaw.split(/[\\/]/).includes("..")
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "file:") return undefined;
    if (parsed.hostname && parsed.hostname !== "localhost") return undefined;
    const decoded = decodeURIComponent(parsed.pathname);
    if (decoded.length === 0 || decoded.includes("\0")) return undefined;
    const normalized = /^\/[a-z]:\//i.test(decoded) ? decoded.slice(1) : decoded;
    if (normalized.split(/[\\/]/).includes("..")) return undefined;
    return normalized;
  } catch {
    return undefined;
  }
}

function collectContentTexts(value: unknown, out: Array<string>, depth = 0): void {
  if (depth > 4 || out.length >= 16 || value == null) return;
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectContentTexts(item, out, depth + 1);
    }
    return;
  }
  const record = readMetaObject(value);
  if (record === undefined) return;
  if (typeof record.text === "string") {
    if (record.text.length > 0) out.push(record.text);
  } else if (record.text !== undefined) {
    collectContentTexts(record.text, out, depth + 1);
  }
  if (record.content !== undefined) {
    collectContentTexts(record.content, out, depth + 1);
  }
}

/** Extracts text from ACP `update.content` blocks (`[{ type: "content", content: { type: "text", text } }]` or `[{ type: "text", text }]`). */
export function extractAntigravityWorkflowContentText(content: unknown): string {
  const texts: Array<string> = [];
  collectContentTexts(content, texts);
  return texts.join("\n");
}

/** Returns true when workflow output text announces a background task that has not yet reached a terminal log state. */
export function isAntigravityBackgroundWorkflowText(text: string): boolean {
  if (!WORKFLOW_BACKGROUND_TEXT_PATTERN.test(text)) {
    return false;
  }
  const terminal = detectWorkflowLogTerminalState(text);
  return !terminal.isCompleted && !terminal.isFailed;
}

function collectRawOutputTexts(rawOutput: unknown, out: Array<string>, depth = 0): void {
  if (depth > 4 || out.length >= 16) return;
  if (typeof rawOutput === "string") {
    if (rawOutput.length > 0) out.push(rawOutput);
    return;
  }
  if (Array.isArray(rawOutput)) {
    for (const item of rawOutput) {
      collectRawOutputTexts(item, out, depth + 1);
    }
    return;
  }
  const record = readMetaObject(rawOutput);
  if (record === undefined) return;
  for (const key of ["output", "text", "message", "combinedOutput", "combined_output", "content"]) {
    if (record[key] !== undefined) {
      collectRawOutputTexts(record[key], out, depth + 1);
    }
  }
}

function isSafeConversationId(conversationId: string): boolean {
  const cid = conversationId.trim();
  return (
    cid.length > 0 &&
    cid !== "." &&
    !cid.includes("/") &&
    !cid.includes("\\") &&
    !cid.includes(":") &&
    !cid.includes("..") &&
    !cid.includes("\0")
  );
}

function isDirectWorkflowLogFile(candidatePath: string, tasksDir: string): boolean {
  const rel = NodePath.relative(tasksDir, candidatePath);
  if (
    rel.length === 0 ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith("..") ||
    NodePath.isAbsolute(rel) ||
    rel.includes("/") ||
    rel.includes("\\") ||
    rel.includes("\0")
  ) {
    return false;
  }
  return /\.log$/i.test(rel);
}

function isWorkflowLogContent(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const stripped = trimmed.startsWith("- ") ? trimmed.slice(2).trimStart() : trimmed;
    if (
      stripped.startsWith("[phase]") ||
      stripped.startsWith("[agent:") ||
      stripped.startsWith('Workflow "') ||
      stripped.startsWith("WorkflowError:") ||
      stripped.startsWith("Traceback (most recent call last):") ||
      trimmed === "Output:"
    ) {
      return true;
    }
  }
  return false;
}

async function readTranscriptTail(
  dataDir: string,
  conversationId: string,
): Promise<string | undefined> {
  const logsDir = NodePath.join(
    dataDir.trim(),
    "brain",
    conversationId.trim(),
    ".system_generated",
    "logs",
  );
  const canonicalLogsDir = await NodeFSP.realpath(logsDir).catch(() => undefined);
  if (canonicalLogsDir === undefined) return undefined;
  const transcriptPath = NodePath.join(canonicalLogsDir, "transcript.jsonl");
  const canonicalTranscript = await NodeFSP.realpath(transcriptPath).catch(() => undefined);
  if (
    canonicalTranscript === undefined ||
    NodePath.dirname(canonicalTranscript) !== canonicalLogsDir
  ) {
    return undefined;
  }
  const opened = await openRegularFileNonBlocking(canonicalTranscript);
  if (opened === undefined) return undefined;
  const { handle, stat } = opened;
  try {
    if (stat.size <= 0) return undefined;
    const offset =
      stat.size > MAX_TRANSCRIPT_TAIL_BYTES ? stat.size - MAX_TRANSCRIPT_TAIL_BYTES : 0;
    const toRead = stat.size - offset;
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      return firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }
    return text;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const TRANSCRIPT_TASK_ID_PATTERN = /^Tool is running as a background task with task id: (\S+)$/mu;
const TRANSCRIPT_TASK_DESC_PATTERN = /^Task Description: (.*)$/mu;

async function discoverWorkflowLogPathFromTranscript(params: {
  readonly dataDir: string;
  readonly conversationId: string;
  readonly canonicalTasksDir: string;
  readonly canonicalClaimed: ReadonlySet<string>;
  readonly startedAtMs: number;
  readonly description: string;
}): Promise<string | undefined> {
  const targetDesc = params.description.trim();
  if (targetDesc.length === 0) return undefined;
  const tail = await readTranscriptTail(params.dataDir, params.conversationId);
  if (tail === undefined || tail.length === 0) return undefined;
  const thresholdMs = params.startedAtMs - 10_000;
  let best: { readonly path: string; readonly distanceMs: number } | undefined;

  for (const line of tail.split("\n")) {
    if (!line.includes("Tool is running as a background task with task id:")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Predicate.isObject(parsed) || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const content = typeof record.content === "string" ? record.content : undefined;
    if (content === undefined) continue;
    const descMatch = TRANSCRIPT_TASK_DESC_PATTERN.exec(content);
    if (descMatch?.[1]?.trim() !== targetDesc) continue;
    const createdAt =
      typeof record.created_at === "string" ? Date.parse(record.created_at) : Number.NaN;
    if (Number.isFinite(createdAt) && createdAt < thresholdMs) continue;

    let candidatePath: string | undefined;
    const urlMatch = WORKFLOW_LOG_URL_PATTERN.exec(content);
    if (urlMatch?.[1] !== undefined) {
      candidatePath = parseSafeFileUrl(urlMatch[1].replace(/[).,;]+$/, ""));
    }
    if (candidatePath === undefined) {
      const taskIdMatch = TRANSCRIPT_TASK_ID_PATTERN.exec(content);
      const stepMatch =
        taskIdMatch?.[1] !== undefined ? /\/task-(\d+)$/i.exec(taskIdMatch[1]) : null;
      if (stepMatch?.[1] !== undefined) {
        candidatePath = NodePath.join(params.canonicalTasksDir, `task-${stepMatch[1]}.log`);
      }
    }
    if (candidatePath === undefined) continue;
    const resolved = NodePath.resolve(candidatePath);
    if (!isDirectWorkflowLogFile(resolved, params.canonicalTasksDir)) continue;
    const canonical = (await NodeFSP.realpath(resolved).catch(() => undefined)) ?? resolved;
    if (
      !isDirectWorkflowLogFile(canonical, params.canonicalTasksDir) ||
      params.canonicalClaimed.has(canonical)
    ) {
      continue;
    }
    const distanceMs = Number.isFinite(createdAt)
      ? Math.abs(createdAt - params.startedAtMs)
      : Number.MAX_SAFE_INTEGER;
    if (best === undefined || distanceMs < best.distanceMs) {
      best = { path: canonical, distanceMs };
    }
  }

  return best?.path;
}

async function readWorkflowTranscriptTerminalState(
  dataDir: string | undefined,
  conversationId: string | undefined,
  logPath: string | undefined,
): Promise<AntigravityWorkflowTerminalState | undefined> {
  if (
    dataDir === undefined ||
    dataDir.trim().length === 0 ||
    conversationId === undefined ||
    !isSafeConversationId(conversationId) ||
    logPath === undefined
  ) {
    return undefined;
  }
  const stepMatch = /^task-(\d+)\.log$/i.exec(NodePath.basename(logPath));
  if (stepMatch?.[1] === undefined) return undefined;
  const taskId = `${conversationId.trim()}/task-${stepMatch[1]}`;
  const tail = await readTranscriptTail(dataDir, conversationId);
  if (tail === undefined || tail.length === 0) return undefined;

  const finishNeedle = `Task id "${taskId}" finished with result:`;
  const senderNeedle = `sender=${taskId} `;
  const cancelNeedle = `Task "${taskId}" cancelled.`;

  for (const line of tail.split("\n")) {
    if (!line.includes(taskId)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Predicate.isObject(parsed) || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const content = typeof record.content === "string" ? record.content : undefined;
    if (content === undefined) continue;
    if (record.type === "SYSTEM_MESSAGE") {
      if (content.includes(senderNeedle) && content.includes(finishNeedle)) {
        return { isCompleted: true, isFailed: false };
      }
      continue;
    }
    if (content.includes(cancelNeedle)) {
      return { isCompleted: false, isFailed: true };
    }
  }
  return undefined;
}

async function readLogHead(path: string): Promise<string | undefined> {
  const opened = await openRegularFileNonBlocking(path);
  if (opened === undefined) return undefined;
  const { handle, stat } = opened;
  try {
    if (stat.size <= 0) return "";
    const toRead = Math.min(stat.size, WORKFLOW_HEAD_PROBE_BYTES);
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Discovers the newest unclaimed workflow `task-*.log` file in `<dataDir>/brain/<conversationId>/.system_generated/tasks/`
 * matching the workflow's description in `transcript.jsonl`, or falling back to workflow-formatted logs
 * whose mtime or birthtime is at or after `startedAtMs - 2000`.
 */
export async function discoverAntigravityWorkflowLogPath(
  params: DiscoverAntigravityWorkflowLogPathParams,
): Promise<string | undefined> {
  if (params.dataDir === undefined || params.dataDir.trim().length === 0) {
    return undefined;
  }
  if (params.conversationId === undefined || !isSafeConversationId(params.conversationId)) {
    return undefined;
  }
  const tasksDir = NodePath.join(
    params.dataDir.trim(),
    "brain",
    params.conversationId.trim(),
    ".system_generated",
    "tasks",
  );
  const canonicalTasksDir = await NodeFSP.realpath(tasksDir).catch(() => undefined);
  if (canonicalTasksDir === undefined) return undefined;

  const canonicalClaimed = new Set<string>();
  if (params.claimedPaths !== undefined) {
    for (const claimed of params.claimedPaths) {
      canonicalClaimed.add(claimed);
      const resolved = await NodeFSP.realpath(claimed).catch(() => undefined);
      if (resolved !== undefined) {
        canonicalClaimed.add(resolved);
      }
    }
  }

  if (params.description !== undefined && params.description.trim().length > 0) {
    const fromTranscript = await discoverWorkflowLogPathFromTranscript({
      dataDir: params.dataDir,
      conversationId: params.conversationId,
      canonicalTasksDir,
      canonicalClaimed,
      startedAtMs: params.startedAtMs,
      description: params.description,
    });
    if (fromTranscript !== undefined) {
      return fromTranscript;
    }
  }

  const entries = await NodeFSP.readdir(canonicalTasksDir, { withFileTypes: true }).catch(
    () => undefined,
  );
  if (entries === undefined) return undefined;

  const thresholdMs = params.startedAtMs - 2_000;
  let best:
    | { readonly path: string; readonly mtimeMs: number; readonly birthtimeMs: number }
    | undefined;

  for (const entry of entries) {
    if (!WORKFLOW_TASK_FILE_PATTERN.test(entry.name) || entry.isSymbolicLink()) {
      continue;
    }
    const candidatePath = NodePath.join(canonicalTasksDir, entry.name);
    const lstat = await NodeFSP.lstat(candidatePath).catch(() => undefined);
    if (lstat === undefined || !lstat.isFile() || lstat.isSymbolicLink()) {
      continue;
    }
    const canonicalTarget = await NodeFSP.realpath(candidatePath).catch(() => undefined);
    if (
      canonicalTarget === undefined ||
      !isDirectWorkflowLogFile(canonicalTarget, canonicalTasksDir) ||
      canonicalClaimed.has(canonicalTarget)
    ) {
      continue;
    }
    const hasBirth = Number.isFinite(lstat.birthtimeMs) && lstat.birthtimeMs > 0;
    if (lstat.mtimeMs < thresholdMs && (!hasBirth || lstat.birthtimeMs < thresholdMs)) {
      continue;
    }
    // Skip non-workflow background task logs (e.g. run_command output) so they never hijack a workflow.
    const head = await readLogHead(canonicalTarget);
    if (head === undefined || !isWorkflowLogContent(head)) {
      continue;
    }
    if (
      best === undefined ||
      lstat.mtimeMs > best.mtimeMs ||
      (lstat.mtimeMs === best.mtimeMs && lstat.birthtimeMs > best.birthtimeMs)
    ) {
      best = { path: canonicalTarget, mtimeMs: lstat.mtimeMs, birthtimeMs: lstat.birthtimeMs };
    }
  }

  return best?.path;
}

/**
 * Resolves the live `task-<stepIndex>.log` path from explicit `file://` references in `rawOutput` or `content`,
 * or from `<dataDir>/brain/<conversationId>/.system_generated/tasks/task-<stepIndex>.log`,
 * strictly confining reads to direct `*.log` files inside that session's tasks directory.
 */
export function resolveAntigravityWorkflowLogPath(
  rawOutput: unknown,
  dataDir?: string,
  conversationId?: string,
  stepIndex?: number,
  content?: unknown,
): string | undefined {
  if (dataDir === undefined || dataDir.trim().length === 0) {
    return undefined;
  }
  if (conversationId === undefined || !isSafeConversationId(conversationId)) {
    return undefined;
  }
  const trimmedDataDir = dataDir.trim();
  const cid = conversationId.trim();
  const tasksDir = NodePath.resolve(trimmedDataDir, "brain", cid, ".system_generated", "tasks");

  const texts: Array<string> = [];
  collectRawOutputTexts(rawOutput, texts);
  if (content !== undefined) {
    collectContentTexts(content, texts);
  }
  for (const text of texts) {
    const match = WORKFLOW_LOG_URL_PATTERN.exec(text);
    if (match?.[1] !== undefined) {
      const cleanedUrl = match[1].replace(/[).,;]+$/, "");
      const localPath = parseSafeFileUrl(cleanedUrl);
      if (
        localPath !== undefined &&
        isDirectWorkflowLogFile(NodePath.resolve(localPath), tasksDir)
      ) {
        return localPath;
      }
    }
  }

  if (stepIndex === undefined || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return undefined;
  }

  return NodePath.join(
    trimmedDataDir,
    "brain",
    cid,
    ".system_generated",
    "tasks",
    `task-${stepIndex}.log`,
  );
}

/** Detects whether a `task-<step>.log` file has reached a terminal completed or failed state. */
export function detectWorkflowLogTerminalState(content: string): AntigravityWorkflowTerminalState {
  let sawOutputHeader = false;
  let sawCompletedBanner = false;
  let sawFailed = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "Output:") {
      sawOutputHeader = true;
      continue;
    }
    if (sawOutputHeader && sawCompletedBanner) {
      continue;
    }
    if (trimmed.startsWith('Workflow "') && trimmed.endsWith("completed.")) {
      sawCompletedBanner = true;
    }
    if (
      (trimmed.startsWith('Workflow "') && trimmed.endsWith("failed.")) ||
      trimmed.startsWith("Traceback (most recent call last):") ||
      trimmed.startsWith("WorkflowError:")
    ) {
      sawFailed = true;
    }
  }

  if (sawFailed) {
    return { isCompleted: false, isFailed: true };
  }
  if (sawCompletedBanner || sawOutputHeader) {
    return { isCompleted: true, isFailed: false };
  }
  return { isCompleted: false, isFailed: false };
}

function normalizeWorkflowAgentState(raw: string): AntigravityWorkflowAgentState {
  switch (raw.trim().toLowerCase()) {
    case "done":
    case "completed":
    case "success":
    case "succeeded":
      return "done";
    case "failed":
    case "error":
    case "errored":
      return "failed";
    case "cancelled":
    case "canceled":
    case "stopped":
      return "cancelled";
    default:
      return "working";
  }
}

function truncateResultPreview(result: string): string {
  if (result.length <= MAX_RESULT_PREVIEW_CHARS) return result;
  return `${result.slice(0, MAX_RESULT_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

function parseWorkflowAgentLine(
  line: string,
  currentPhase: string | undefined,
): AntigravityWorkflowAgent | undefined {
  if (!line.startsWith("[agent:")) return undefined;
  const afterPrefix = line.slice("[agent:".length);
  const bracketEnd = afterPrefix.indexOf("]");
  if (bracketEnd === -1) return undefined;

  const agentType = afterPrefix.slice(0, bracketEnd).trim();
  const rest = afterPrefix.slice(bracketEnd + 1).trim();
  const colonIdx = rest.indexOf(":");
  if (colonIdx === -1) return undefined;

  const role = rest.slice(0, colonIdx).trim();
  if (role.length === 0) return undefined;

  const statusAndMore = rest.slice(colonIdx + 1).trim();
  const wsMatch = /\s/.exec(statusAndMore);
  const rawState = (wsMatch === null ? statusAndMore : statusAndMore.slice(0, wsMatch.index))
    .replace(/:+$/, "")
    .trim();
  const state = normalizeWorkflowAgentState(rawState || "working");
  const remainder = wsMatch === null ? "" : statusAndMore.slice(wsMatch.index).trim();

  let conversationId: string | undefined;
  let result: string | undefined;

  if (remainder.startsWith("(")) {
    const afterParen = remainder.slice(1);
    const closeIdx = afterParen.indexOf(")");
    if (closeIdx !== -1) {
      const cid = afterParen.slice(0, closeIdx).trim();
      if (cid.length > 0) conversationId = cid;
      const afterClose = afterParen.slice(closeIdx + 1).trim();
      const cleaned = (afterClose.startsWith(":") ? afterClose.slice(1) : afterClose).trim();
      if (cleaned.length > 0) result = truncateResultPreview(cleaned);
    } else if (remainder.length > 0) {
      result = truncateResultPreview(remainder);
    }
  } else if (remainder.length > 0) {
    result = truncateResultPreview(remainder);
  }

  const id = conversationId ?? (currentPhase !== undefined ? `${currentPhase}::${role}` : role);

  return {
    id,
    role,
    agentType,
    state,
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(currentPhase !== undefined ? { phase: currentPhase } : {}),
  };
}

interface MutableWorkflowPhase {
  name: string;
  status: AntigravityWorkflowPhaseStatus;
  logs: Array<string>;
  agents: Array<AntigravityWorkflowAgent>;
}

/**
 * Parses Antigravity `task-<stepIndex>.log` or `run_workflow` tool output into structured phases,
 * agents, logs, and trailing stdout output.
 */
export function parseAntigravityWorkflowLogContent(
  content: string,
  state: AntigravityWorkflowState,
  declaredPhases: ReadonlyArray<string> = [],
): AntigravityWorkflowParsedLog {
  const isDone = state === "completed";
  const isFailed = state === "failed";

  const phases: Array<MutableWorkflowPhase> = [];
  const phaseIndex = new Map<string, number>();
  const phaseAgentIndices: Array<Map<string, number>> = [];
  const agents: Array<AntigravityWorkflowAgent> = [];
  const agentIndex = new Map<string, number>();
  const logs: Array<string> = [];
  const outputLines: Array<string> = [];
  let inOutput = false;
  let activePhaseIdx: number | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    if (inOutput) {
      outputLines.push(rawLine);
      continue;
    }
    const trimmed = rawLine.trim();
    if (trimmed === "Output:") {
      inOutput = true;
      continue;
    }
    if (
      trimmed.length === 0 ||
      trimmed === "Logs:" ||
      trimmed.startsWith("Duration:") ||
      (trimmed.startsWith('Workflow "') &&
        (trimmed.endsWith("completed.") || trimmed.endsWith("failed.")))
    ) {
      continue;
    }

    const entry = trimmed.startsWith("- ") ? trimmed.slice(2) : trimmed;
    if (entry.startsWith("[phase]")) {
      const phaseName = entry.slice("[phase]".length).trim();
      if (phaseName.length > 0) {
        if (activePhaseIdx !== undefined) {
          const prev = phases[activePhaseIdx];
          if (prev !== undefined && prev.status === "running") {
            prev.status = "done";
          }
        }
        const existingIdx = phaseIndex.get(phaseName);
        if (existingIdx !== undefined) {
          const existing = phases[existingIdx];
          if (existing !== undefined) {
            existing.status = "running";
          }
          activePhaseIdx = existingIdx;
        } else if (phases.length < MAX_WORKFLOW_PHASES) {
          const idx = phases.length;
          phaseIndex.set(phaseName, idx);
          phaseAgentIndices.push(new Map());
          phases.push({
            name: phaseName,
            status: "running",
            logs: [],
            agents: [],
          });
          activePhaseIdx = idx;
        } else {
          activePhaseIdx = undefined;
        }
      }
      continue;
    }

    const currentPhaseName =
      activePhaseIdx === undefined ? undefined : phases[activePhaseIdx]?.name;
    const agentEntry = parseWorkflowAgentLine(entry, currentPhaseName);
    if (agentEntry !== undefined) {
      const roleKey = `role:${agentEntry.phase ?? ""}\u0000${agentEntry.role}`;
      const cidKey =
        agentEntry.conversationId !== undefined ? `cid:${agentEntry.conversationId}` : undefined;
      let existingAgentIdx =
        cidKey !== undefined ? agentIndex.get(cidKey) : agentIndex.get(roleKey);
      if (existingAgentIdx === undefined && cidKey !== undefined) {
        const roleIdx = agentIndex.get(roleKey);
        if (roleIdx !== undefined && agents[roleIdx]?.conversationId === undefined) {
          existingAgentIdx = roleIdx;
          agentIndex.delete(roleKey);
          agentIndex.set(cidKey, roleIdx);
        }
      }
      if (existingAgentIdx !== undefined) {
        agents[existingAgentIdx] = agentEntry;
      } else if (agents.length < MAX_WORKFLOW_AGENTS) {
        agentIndex.set(cidKey ?? roleKey, agents.length);
        agents.push(agentEntry);
      }

      if (activePhaseIdx !== undefined) {
        const phase = phases[activePhaseIdx];
        const phaseMap = phaseAgentIndices[activePhaseIdx];
        if (phase !== undefined && phaseMap !== undefined) {
          const pRoleKey = `role:${agentEntry.role}`;
          const pCidKey =
            agentEntry.conversationId !== undefined
              ? `cid:${agentEntry.conversationId}`
              : undefined;
          let phaseAgentIdx =
            pCidKey !== undefined ? phaseMap.get(pCidKey) : phaseMap.get(pRoleKey);
          if (phaseAgentIdx === undefined && pCidKey !== undefined) {
            const roleIdx = phaseMap.get(pRoleKey);
            if (roleIdx !== undefined && phase.agents[roleIdx]?.conversationId === undefined) {
              phaseAgentIdx = roleIdx;
              phaseMap.delete(pRoleKey);
              phaseMap.set(pCidKey, roleIdx);
            }
          }
          if (phaseAgentIdx !== undefined) {
            phase.agents[phaseAgentIdx] = agentEntry;
          } else if (phase.agents.length < MAX_WORKFLOW_AGENTS) {
            phaseMap.set(pCidKey ?? pRoleKey, phase.agents.length);
            phase.agents.push(agentEntry);
          }
        }
      }
      continue;
    }

    if (logs.length >= MAX_RETAINED_LOGS) {
      logs.shift();
    }
    logs.push(entry);

    if (activePhaseIdx !== undefined) {
      const phase = phases[activePhaseIdx];
      if (phase !== undefined) {
        if (phase.logs.length >= MAX_RETAINED_LOGS) {
          phase.logs.shift();
        }
        phase.logs.push(entry);
      }
    }
  }

  const currentPhase = activePhaseIdx === undefined ? undefined : phases[activePhaseIdx]?.name;
  if ((isDone || isFailed) && activePhaseIdx !== undefined) {
    const last = phases[activePhaseIdx];
    if (last !== undefined) {
      last.status = isFailed ? "failed" : "done";
    }
  }

  for (const declared of declaredPhases) {
    if (!phaseIndex.has(declared) && phases.length < MAX_WORKFLOW_PHASES) {
      phaseIndex.set(declared, phases.length);
      phases.push({
        name: declared,
        status: "pending",
        logs: [],
        agents: [],
      });
    }
  }

  const rawOutputText = outputLines.length > 0 ? outputLines.join("\n").trim() : "";
  const output =
    rawOutputText.length > MAX_WORKFLOW_OUTPUT_CHARS
      ? rawOutputText.slice(-MAX_WORKFLOW_OUTPUT_CHARS).replace(/^[\uDC00-\uDFFF]/u, "")
      : rawOutputText;

  return {
    ...(currentPhase !== undefined ? { currentPhase } : {}),
    phases,
    agents,
    logs,
    ...(output.length > 0 ? { output } : {}),
  };
}

function extractWorkflowDescription(rawInput: unknown, fallbackTitle?: string): string {
  const input = readMetaObject(rawInput);
  const desc =
    typeof input?.Description === "string"
      ? input.Description.trim()
      : typeof input?.description === "string"
        ? input.description.trim()
        : "";
  if (desc.length > 0) return desc;
  if (fallbackTitle !== undefined) {
    const cleaned = fallbackTitle.trim();
    if (cleaned.length > 0 && !WORKFLOW_TITLE_PATTERN.test(cleaned)) {
      return cleaned;
    }
  }
  return "Workflow";
}

export function extractAntigravityWorkflowRawOutputText(
  rawOutput: unknown,
  content?: unknown,
): string {
  let primary = "";
  if (typeof rawOutput === "string") {
    primary = rawOutput;
  } else {
    const record = readMetaObject(rawOutput);
    if (record !== undefined) {
      for (const key of ["output", "combinedOutput", "combined_output", "text", "message"]) {
        const value = record[key];
        if (typeof value === "string" && value.length > 0) {
          primary = value;
          break;
        }
      }
    }
  }
  const fromContent = content !== undefined ? extractAntigravityWorkflowContentText(content) : "";
  if (primary.length > 0 && fromContent.length > 0 && primary !== fromContent) {
    return `${primary}\n${fromContent}`;
  }
  return primary.length > 0 ? primary : fromContent;
}

/** Builds a `__harpiaWorkflow` snapshot from a tool call and optional live log content. */
export function buildAntigravityWorkflowSnapshot(
  params: BuildAntigravityWorkflowSnapshotParams,
): AntigravityWorkflowSnapshot {
  const { toolCall } = params;
  const effectiveContent =
    params.logContent ??
    extractAntigravityWorkflowRawOutputText(toolCall.data.rawOutput, toolCall.data.content);
  const terminalFromLog =
    effectiveContent.length > 0
      ? detectWorkflowLogTerminalState(effectiveContent)
      : { isCompleted: false, isFailed: false };

  const state: AntigravityWorkflowState =
    toolCall.status === "failed" || terminalFromLog.isFailed
      ? "failed"
      : toolCall.status === "completed" || terminalFromLog.isCompleted
        ? "completed"
        : "running";

  const parsed = parseAntigravityWorkflowLogContent(
    effectiveContent,
    state,
    params.declaredPhases ?? [],
  );

  const description = extractWorkflowDescription(toolCall.data.rawInput, toolCall.title);
  const stepIndex =
    params.stepIndex ??
    extractAntigravityWorkflowStepIndex(
      toolCall.toolCallId,
      toolCall.data.rawInput,
      toolCall.data.rawOutput,
      toolCall.data.meta ?? toolCall.data._meta,
      toolCall.data.content,
    );

  return {
    callId: toolCall.toolCallId,
    ...(params.conversationId !== undefined ? { conversationId: params.conversationId } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    description,
    state,
    ...(params.startedAt !== undefined ? { startedAt: params.startedAt } : {}),
    ...(params.settledAt !== undefined ? { settledAt: params.settledAt } : {}),
    ...(params.durationSeconds !== undefined ? { durationSeconds: params.durationSeconds } : {}),
    ...(parsed.currentPhase !== undefined ? { currentPhase: parsed.currentPhase } : {}),
    phases: parsed.phases,
    agents: parsed.agents,
    logs: parsed.logs,
    ...(parsed.output !== undefined ? { output: parsed.output } : {}),
    ...(params.logPath !== undefined ? { logPath: params.logPath } : {}),
  };
}

async function resolveConfinedLogPath(
  logPath: string,
  dataDir?: string,
  conversationId?: string,
): Promise<string | undefined> {
  if (dataDir === undefined || dataDir.trim().length === 0) return undefined;
  if (conversationId === undefined || !isSafeConversationId(conversationId)) return undefined;
  const trimmed = logPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;

  const tasksDir = NodePath.join(
    dataDir.trim(),
    "brain",
    conversationId.trim(),
    ".system_generated",
    "tasks",
  );
  const canonicalTasksDir = await NodeFSP.realpath(tasksDir).catch(() => undefined);
  if (canonicalTasksDir === undefined) return undefined;

  const canonicalTarget = await NodeFSP.realpath(trimmed).catch(() => undefined);
  if (canonicalTarget === undefined) return undefined;

  if (!isDirectWorkflowLogFile(canonicalTarget, canonicalTasksDir)) {
    return undefined;
  }
  return canonicalTarget;
}

async function readTailBytes(
  logPath: string,
  dataDir: string | undefined,
  conversationId: string | undefined,
  maxBytes: number,
): Promise<
  { readonly size: number; readonly mtimeMs: number; readonly content: string } | undefined
> {
  const canonicalTarget = await resolveConfinedLogPath(logPath, dataDir, conversationId);
  if (canonicalTarget === undefined) return undefined;

  const opened = await openRegularFileNonBlocking(canonicalTarget);
  if (opened === undefined) return undefined;
  const { handle, stat } = opened;
  try {
    if (stat.size <= 0) return undefined;
    const offset = stat.size > maxBytes ? stat.size - maxBytes : 0;
    const toRead = stat.size - offset;
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      content: buffer.subarray(0, bytesRead).toString("utf8"),
    };
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Reads the bounded tail (up to 512KB) of a workflow log file confined within the session tasks dir. */
export const readAntigravityWorkflowLogTail = Effect.fn(
  "AntigravityWorkflow.readAntigravityWorkflowLogTail",
)(function* (
  logPath: string,
  dataDir?: string,
  conversationId?: string,
): Effect.fn.Return<string | undefined> {
  const result = yield* Effect.promise(() =>
    readTailBytes(logPath, dataDir, conversationId, MAX_WORKFLOW_LOG_BYTES),
  );
  return result?.content;
});

/**
 * Starts a scope-managed Effect fiber that tails a workflow log file (up to 512KB) confined
 * within the session tasks dir, polling at 200ms while active and backing off to 500ms while idle, up to 15m.
 */
export const startAntigravityWorkflowLogWatcher = Effect.fn(
  "AntigravityWorkflow.startAntigravityWorkflowLogWatcher",
)(function* (
  params: AntigravityWorkflowLogWatcherParams,
): Effect.fn.Return<AntigravityWorkflowLogWatcherHandle> {
  if (
    params.dataDir === undefined ||
    params.dataDir.trim().length === 0 ||
    params.conversationId === undefined ||
    !isSafeConversationId(params.conversationId) ||
    (params.logPath === undefined &&
      params.getLogPath === undefined &&
      params.discoverLogPath === undefined)
  ) {
    return { stop: Effect.void };
  }

  const activePollMs = params.activePollMs ?? DEFAULT_ACTIVE_POLL_MS;
  const idlePollMs = params.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
  const maxWatchMs = params.maxWatchMs ?? DEFAULT_MAX_WATCH_MS;

  const watchLoop = Effect.gen(function* () {
    let activeLogPath = params.logPath;
    let lastSize = 0;
    let lastMtimeMs: number | undefined;
    let lastLogContent: string | undefined;
    let lastTranscriptCheckMs = yield* Clock.currentTimeMillis;
    let idlePolls = 0;
    let settled = false;
    const deadlineMs = lastTranscriptCheckMs + maxWatchMs;

    while ((yield* Clock.currentTimeMillis) < deadlineMs) {
      let changed = false;
      if (activeLogPath === undefined) {
        const fromGetter = params.getLogPath?.();
        if (fromGetter !== undefined) {
          activeLogPath = fromGetter;
        } else if (params.discoverLogPath !== undefined) {
          const discover = params.discoverLogPath;
          const discovered = yield* Effect.promise(() => discover());
          if (discovered !== undefined) {
            activeLogPath = discovered;
            params.onLogPathDiscovered?.(discovered);
          }
        }
      }

      const currentLogPath = activeLogPath;
      const canonicalLogPath =
        currentLogPath === undefined
          ? undefined
          : yield* Effect.promise(() =>
              resolveConfinedLogPath(currentLogPath, params.dataDir, params.conversationId),
            );
      const stat =
        canonicalLogPath === undefined
          ? undefined
          : yield* Effect.promise(() => NodeFSP.stat(canonicalLogPath).catch(() => undefined));
      if (
        canonicalLogPath !== undefined &&
        stat !== undefined &&
        stat.isFile() &&
        stat.size > 0 &&
        (stat.size !== lastSize || stat.mtimeMs !== lastMtimeMs)
      ) {
        const tail = yield* Effect.promise(() =>
          readTailBytes(
            canonicalLogPath,
            params.dataDir,
            params.conversationId,
            MAX_WORKFLOW_LOG_BYTES,
          ),
        );
        if (tail !== undefined && tail.content.length > 0) {
          lastSize = tail.size;
          lastMtimeMs = tail.mtimeMs;
          lastLogContent = tail.content;
          changed = true;

          const description = params.getDescription();
          const declaredPhases = params.getDeclaredPhases();
          const terminal = detectWorkflowLogTerminalState(tail.content);
          const nowMs = yield* Clock.currentTimeMillis;
          const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
          const durationSeconds =
            params.startedAt !== undefined && (terminal.isCompleted || terminal.isFailed)
              ? Math.max(0, (nowMs - Date.parse(params.startedAt)) / 1000)
              : undefined;

          const snapshot = buildAntigravityWorkflowSnapshot({
            toolCall: {
              toolCallId: params.callId,
              title: description,
              status: terminal.isFailed
                ? "failed"
                : terminal.isCompleted
                  ? "completed"
                  : "inProgress",
              data: { rawInput: { Description: description } },
            },
            ...(params.conversationId !== undefined
              ? { conversationId: params.conversationId }
              : {}),
            ...(params.stepIndex !== undefined ? { stepIndex: params.stepIndex } : {}),
            logContent: tail.content,
            declaredPhases,
            ...(activeLogPath !== undefined ? { logPath: activeLogPath } : {}),
            ...(params.startedAt !== undefined ? { startedAt: params.startedAt } : {}),
            ...(terminal.isCompleted || terminal.isFailed ? { settledAt: nowIso } : {}),
            ...(durationSeconds !== undefined && Number.isFinite(durationSeconds)
              ? { durationSeconds }
              : {}),
          });

          yield* params.onSnapshot(snapshot, tail.content).pipe(Effect.ignore);

          if (terminal.isCompleted || terminal.isFailed) {
            settled = true;
            break;
          }
        }
      }

      const nowMs = yield* Clock.currentTimeMillis;
      if (
        !changed &&
        activeLogPath !== undefined &&
        nowMs - lastTranscriptCheckMs >= TRANSCRIPT_POLL_INTERVAL_MS
      ) {
        lastTranscriptCheckMs = nowMs;
        const transcriptTerminal = yield* Effect.promise(() =>
          readWorkflowTranscriptTerminalState(params.dataDir, params.conversationId, activeLogPath),
        );
        if (
          transcriptTerminal !== undefined &&
          (transcriptTerminal.isCompleted || transcriptTerminal.isFailed)
        ) {
          const description = params.getDescription();
          const declaredPhases = params.getDeclaredPhases();
          const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
          const durationSeconds =
            params.startedAt !== undefined
              ? Math.max(0, (nowMs - Date.parse(params.startedAt)) / 1000)
              : undefined;
          const snapshot = buildAntigravityWorkflowSnapshot({
            toolCall: {
              toolCallId: params.callId,
              title: description,
              status: transcriptTerminal.isFailed ? "failed" : "completed",
              data: { rawInput: { Description: description } },
            },
            ...(params.conversationId !== undefined
              ? { conversationId: params.conversationId }
              : {}),
            ...(params.stepIndex !== undefined ? { stepIndex: params.stepIndex } : {}),
            ...(lastLogContent !== undefined ? { logContent: lastLogContent } : {}),
            declaredPhases,
            logPath: activeLogPath,
            ...(params.startedAt !== undefined ? { startedAt: params.startedAt } : {}),
            settledAt: nowIso,
            ...(durationSeconds !== undefined && Number.isFinite(durationSeconds)
              ? { durationSeconds }
              : {}),
          });
          yield* params.onSnapshot(snapshot, lastLogContent).pipe(Effect.ignore);
          settled = true;
          break;
        }
      }

      if (changed) {
        idlePolls = 0;
      } else {
        idlePolls += 1;
      }

      const sleepMs = idlePolls < IDLE_BACKOFF_POLLS ? activePollMs : idlePollMs;
      yield* Effect.sleep(Duration.millis(sleepMs));
    }

    if (!settled && params.onTimeout !== undefined) {
      yield* params.onTimeout().pipe(Effect.ignore);
    }
  });

  const fiber = yield* Effect.forkIn(watchLoop, params.scope);
  return {
    stop: Fiber.interrupt(fiber).pipe(Effect.asVoid),
  };
});
