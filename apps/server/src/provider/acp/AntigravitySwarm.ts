// oxlint-disable effecttsgo/node-builtin-import -- realpath-confined reads of Antigravity swarm state and screenshots under dataDir/brain.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as EffectAcpSchema from "effect-acp/compat";

export const AGENT_SWARM_OUTPUT_KEY = "__harpiaSwarm";

export type AntigravitySwarmWorkerState = "working" | "waiting" | "stopped" | "killed";
export type AntigravitySwarmState = "running" | "completed" | "failed";
export type AntigravitySwarmToolName = "swarm" | "post_message" | "read_board" | "swarm_wait";

export interface AntigravitySwarmGoal {
  readonly title: string;
  readonly line?: string;
}

export interface AntigravitySwarmThread {
  readonly id: string;
  readonly title: string;
  readonly goal?: string;
  readonly tasks: ReadonlyArray<string>;
}

export interface AntigravitySwarmPlan {
  readonly goal?: AntigravitySwarmGoal;
  readonly tasks: Readonly<Record<string, string>>;
  readonly threads: ReadonlyArray<AntigravitySwarmThread>;
}

export interface AntigravitySwarmWorker {
  readonly name: string;
  readonly role?: string;
  readonly model?: string;
  readonly state: AntigravitySwarmWorkerState;
  readonly conversationId?: string;
  readonly task?: string;
}

export interface AntigravitySwarmMessage {
  readonly id?: string;
  readonly sender: string;
  readonly channel: string;
  readonly body: string;
  readonly timestamp?: string;
}

export interface AntigravitySwarmScreenshot {
  readonly path: string;
  readonly caption: string;
  readonly workerName?: string;
  readonly channel?: string;
  readonly timestamp?: string;
}

export interface AntigravitySwarmSnapshot {
  readonly callId: string;
  readonly conversationId?: string;
  readonly title: string;
  readonly goal?: AntigravitySwarmGoal;
  readonly tasks: Readonly<Record<string, string>>;
  readonly threads: ReadonlyArray<AntigravitySwarmThread>;
  readonly workers: ReadonlyArray<AntigravitySwarmWorker>;
  readonly messages: ReadonlyArray<AntigravitySwarmMessage>;
  readonly screenshots: ReadonlyArray<AntigravitySwarmScreenshot>;
  readonly channels: ReadonlyArray<string>;
  readonly state: AntigravitySwarmState;
  readonly updatedAt: string;
}

export interface AntigravitySwarmEnricherOptions {
  readonly dataDir?: string | undefined;
  readonly getConversationId?: (() => string | undefined) | undefined;
}

const MAX_SWARM_JSON_BYTES = 256 * 1024;
const MAX_SWARM_SESSIONS = 32;
const MAX_SWARM_TRACKED_CALLS = 256;
const MAX_SWARM_WORKERS = 64;
const MAX_SWARM_CHANNELS = 64;
const MAX_SWARM_MESSAGES = 50;
const MAX_SWARM_SCREENSHOTS = 30;
const MAX_SWARM_BATCH_ADD = 64;
const MAX_SWARM_BODY_CHARS = 2048;
const MAX_SWARM_CAPTION_CHARS = 512;
const MAX_SWARM_TASK_CHARS = 512;
const SAFE_CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_SCREENSHOT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);

const SWARM_TOOL_NAMES = new Set<AntigravitySwarmToolName>([
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
]);

const SWARM_TITLE_TO_TOOL = new Map<string, AntigravitySwarmToolName>([
  ["Running swarm", "swarm"],
  ["Run swarm?", "swarm"],
  ["Run swarm", "swarm"],
  ["Running post_message", "post_message"],
  ["Run post_message?", "post_message"],
  ["Run post_message", "post_message"],
  ["Running read_board", "read_board"],
  ["Run read_board?", "read_board"],
  ["Run read_board", "read_board"],
  ["Running swarm_wait", "swarm_wait"],
  ["Run swarm_wait?", "swarm_wait"],
  ["Run swarm_wait", "swarm_wait"],
]);

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanHandle(value: unknown): string | undefined {
  const str = nonEmptyString(value);
  if (str === undefined) return undefined;
  const cleaned = str.replace(/^@+/, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function cleanChannel(value: unknown): string | undefined {
  const str = nonEmptyString(value);
  if (str === undefined) return undefined;
  const cleaned = str.replace(/^#+/, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

function isSafeConversationId(conversationId: string): boolean {
  const trimmed = conversationId.trim();
  return (
    trimmed.length > 0 &&
    trimmed !== "." &&
    trimmed !== ".." &&
    !trimmed.includes("..") &&
    SAFE_CONVERSATION_ID_PATTERN.test(trimmed)
  );
}

function hasParentTraversal(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((segment) => segment === "..");
}

async function resolveBrainRoot(dataDir: string): Promise<string | undefined> {
  const trimmed = dataDir.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;
  const brainPath = NodePath.join(trimmed, "brain");
  return NodeFSP.realpath(brainPath).catch(() => undefined);
}

function truncateSwarmText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1)).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

function hasAllowedScreenshotExtension(filePath: string): boolean {
  return ALLOWED_SCREENSHOT_EXTENSIONS.has(NodePath.extname(filePath).toLowerCase());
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

async function readConfinedBrainText(
  dataDir: string,
  conversationId: string,
  relativeSegments: ReadonlyArray<string>,
): Promise<string | undefined> {
  if (!isSafeConversationId(conversationId)) return undefined;
  const brainRoot = await resolveBrainRoot(dataDir);
  if (brainRoot === undefined) return undefined;

  const candidate = NodePath.join(brainRoot, conversationId.trim(), ...relativeSegments);
  if (!isWithinRoot(candidate, brainRoot)) return undefined;

  const canonicalTarget = await NodeFSP.realpath(candidate).catch(() => undefined);
  if (canonicalTarget === undefined || !isWithinRoot(canonicalTarget, brainRoot)) {
    return undefined;
  }

  const opened = await openRegularFileNonBlocking(canonicalTarget);
  if (opened === undefined) return undefined;
  const { handle, stat } = opened;
  try {
    if (stat.size === 0 || stat.size > MAX_SWARM_JSON_BYTES) {
      return undefined;
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readConfinedBrainJson(
  dataDir: string,
  conversationId: string,
  relativeSegments: ReadonlyArray<string>,
): Promise<unknown> {
  const raw = await readConfinedBrainText(dataDir, conversationId, relativeSegments);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function parsePlanJson(raw: unknown): AntigravitySwarmPlan | undefined {
  const root = readRecord(raw);
  if (root === undefined) return undefined;

  let goal: AntigravitySwarmGoal | undefined;
  const rawGoal = readRecord(root.goal);
  if (rawGoal !== undefined) {
    const title = nonEmptyString(rawGoal.title);
    if (title !== undefined) {
      const line = nonEmptyString(rawGoal.line);
      goal = line === undefined ? { title } : { title, line };
    }
  }

  const tasks: Record<string, string> = {};
  const rawTasks = readRecord(root.tasks);
  if (rawTasks !== undefined) {
    for (const [key, value] of Object.entries(rawTasks)) {
      const name = cleanHandle(key);
      const summary = nonEmptyString(value);
      if (name !== undefined && !UNSAFE_OBJECT_KEYS.has(name) && summary !== undefined) {
        tasks[name] = truncateSwarmText(summary, MAX_SWARM_TASK_CHARS);
      }
    }
  }

  const threads: Array<AntigravitySwarmThread> = [];
  if (Array.isArray(root.threads)) {
    for (const entry of root.threads) {
      const rec = readRecord(entry);
      if (rec === undefined) continue;
      const id = nonEmptyString(rec.id);
      const title = nonEmptyString(rec.title);
      if (id === undefined || title === undefined) continue;
      const threadGoal = nonEmptyString(rec.goal);
      const threadTasks = Array.isArray(rec.tasks)
        ? rec.tasks
            .map((item) => cleanHandle(item))
            .filter((item): item is string => item !== undefined)
        : [];
      threads.push({
        id,
        title,
        ...(threadGoal === undefined ? {} : { goal: threadGoal }),
        tasks: threadTasks,
      });
    }
  }

  if (goal === undefined && Object.keys(tasks).length === 0 && threads.length === 0) {
    return undefined;
  }
  return {
    ...(goal === undefined ? {} : { goal }),
    tasks,
    threads,
  };
}

function parseMemberState(member: Record<string, unknown>): AntigravitySwarmWorkerState {
  const explicitState = nonEmptyString(member.state)?.toLowerCase();
  const desiredState = nonEmptyString(member.desired_state)?.toUpperCase();
  const phase = nonEmptyString(member.phase)?.toUpperCase();
  const wakeMode = nonEmptyString(member.wake_mode)?.toLowerCase();

  if (
    member.killed === true ||
    desiredState === "KILLED" ||
    phase === "KILLED" ||
    explicitState === "killed"
  ) {
    return "killed";
  }
  if (desiredState === "STOPPED" || phase === "STOPPED" || explicitState === "stopped") {
    return "stopped";
  }
  if (wakeMode === "mentions" || wakeMode === "anything" || explicitState === "waiting") {
    return "waiting";
  }
  if (
    wakeMode === "working" ||
    explicitState === "working" ||
    ((desiredState === undefined || desiredState === "RUNNING") &&
      (phase === undefined || phase === "RUNNING"))
  ) {
    return "working";
  }
  return "waiting";
}

function parseMembersJson(raw: unknown): Array<AntigravitySwarmWorker> {
  const root = readRecord(raw);
  if (root === undefined) return [];
  const membersRecord = readRecord(root.members) ?? root;
  const workers: Array<AntigravitySwarmWorker> = [];
  for (const [rawName, entry] of Object.entries(membersRecord)) {
    if (workers.length >= MAX_SWARM_WORKERS) break;
    const member = readRecord(entry);
    if (member === undefined) continue;
    const name = cleanHandle(rawName);
    if (name === undefined || name === "coordinator" || UNSAFE_OBJECT_KEYS.has(name)) continue;
    const role = nonEmptyString(member.role);
    if (role?.toLowerCase() === "coordinator") continue;
    const model = nonEmptyString(member.model);
    const conversationId =
      nonEmptyString(member.conversation_id) ?? nonEmptyString(member.conversationId);
    workers.push({
      name,
      ...(role === undefined ? {} : { role }),
      ...(model === undefined ? {} : { model }),
      state: parseMemberState(member),
      ...(conversationId === undefined ? {} : { conversationId }),
    });
  }
  return workers;
}

export const readAntigravitySwarmPlan = Effect.fn("AntigravitySwarm.readAntigravitySwarmPlan")(
  function* (
    dataDir: string,
    conversationId: string,
  ): Effect.fn.Return<AntigravitySwarmPlan | undefined> {
    const raw = yield* Effect.promise(() =>
      readConfinedBrainJson(dataDir, conversationId, [".system_generated", "swarm", "plan.json"]),
    );
    return parsePlanJson(raw);
  },
);

function parseBoardJsonl(raw: string): Array<AntigravitySwarmMessage> {
  const messages: Array<AntigravitySwarmMessage> = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      continue;
    }
    const rec = readRecord(parsed);
    if (rec === undefined) continue;
    const body =
      nonEmptyString(rec.text) ?? nonEmptyString(rec.body) ?? nonEmptyString(rec.message);
    if (body === undefined) continue;
    const sender =
      cleanHandle(rec.agent) ?? cleanHandle(rec.sender) ?? cleanHandle(rec.author) ?? "coordinator";
    const channel = cleanChannel(rec.channel) ?? "main";
    const seq =
      typeof rec.seq === "number" && Number.isFinite(rec.seq) ? String(rec.seq) : undefined;
    const id = seq ?? nonEmptyString(rec.id) ?? nonEmptyString(rec.request_id);
    const timestamp = nonEmptyString(rec.time) ?? nonEmptyString(rec.timestamp);
    messages.push({
      ...(id === undefined ? {} : { id }),
      sender,
      channel,
      body: truncateSwarmText(body, MAX_SWARM_BODY_CHARS),
      ...(timestamp === undefined ? {} : { timestamp }),
    });
  }
  return messages.length > MAX_SWARM_MESSAGES ? messages.slice(-MAX_SWARM_MESSAGES) : messages;
}

export const readAntigravitySwarmBoard = Effect.fn("AntigravitySwarm.readAntigravitySwarmBoard")(
  function* (
    dataDir: string,
    conversationId: string,
  ): Effect.fn.Return<ReadonlyArray<AntigravitySwarmMessage>> {
    const raw = yield* Effect.promise(() =>
      readConfinedBrainText(dataDir, conversationId, [".system_generated", "swarm", "board.jsonl"]),
    );
    return raw === undefined ? [] : parseBoardJsonl(raw);
  },
);

export const readAntigravitySwarmMembers = Effect.fn(
  "AntigravitySwarm.readAntigravitySwarmMembers",
)(function* (
  dataDir: string,
  conversationId: string,
): Effect.fn.Return<ReadonlyArray<AntigravitySwarmWorker>> {
  const raw = yield* Effect.promise(() =>
    readConfinedBrainJson(dataDir, conversationId, [".system_generated", "swarm", "members.json"]),
  );
  return parseMembersJson(raw);
});

function normalizeScreenshotPathCandidate(rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return undefined;
  if (/^file:\/\//i.test(trimmed)) {
    const rawAfterScheme = trimmed.slice("file://".length);
    if (hasParentTraversal(rawAfterScheme)) return undefined;
    let decodedRaw: string;
    try {
      decodedRaw = decodeURIComponent(rawAfterScheme);
    } catch {
      return undefined;
    }
    if (decodedRaw.includes("\0") || hasParentTraversal(decodedRaw)) return undefined;
    try {
      const url = new URL(trimmed);
      if (url.hostname && url.hostname !== "localhost") return undefined;
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.includes("\0") || hasParentTraversal(pathname)) return undefined;
      return /^\/[a-z]:\//i.test(pathname) ? pathname.slice(1) : pathname;
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

export function parseSwarmScreenshotsFromText(
  text: string,
  meta?: {
    readonly workerName?: string;
    readonly channel?: string;
    readonly timestamp?: string;
  },
): Array<AntigravitySwarmScreenshot> {
  const results: Array<AntigravitySwarmScreenshot> = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^screenshot:/i.test(trimmed)) continue;
    const afterPrefix = trimmed.slice("Screenshot:".length);
    const pipeIdx = afterPrefix.indexOf("|");
    const rawPath = (pipeIdx === -1 ? afterPrefix : afterPrefix.slice(0, pipeIdx)).trim();
    if (rawPath.length === 0) continue;
    const rawCaption = pipeIdx === -1 ? "" : afterPrefix.slice(pipeIdx + 1).trim();
    const caption = truncateSwarmText(rawCaption, MAX_SWARM_CAPTION_CHARS);
    results.push({
      path: rawPath,
      caption,
      ...(meta?.workerName === undefined ? {} : { workerName: meta.workerName }),
      ...(meta?.channel === undefined ? {} : { channel: meta.channel }),
      ...(meta?.timestamp === undefined ? {} : { timestamp: meta.timestamp }),
    });
  }
  return results;
}

export const confineSwarmScreenshots = Effect.fn("AntigravitySwarm.confineSwarmScreenshots")(
  function* (
    screenshots: ReadonlyArray<AntigravitySwarmScreenshot>,
    dataDir: string,
  ): Effect.fn.Return<ReadonlyArray<AntigravitySwarmScreenshot>> {
    if (screenshots.length === 0) return [];
    const brainRoot = yield* Effect.promise(() => resolveBrainRoot(dataDir));
    if (brainRoot === undefined) return [];

    const confined: Array<AntigravitySwarmScreenshot> = [];
    for (const entry of screenshots) {
      const normalized = normalizeScreenshotPathCandidate(entry.path);
      if (
        normalized === undefined ||
        !NodePath.isAbsolute(normalized) ||
        hasParentTraversal(normalized) ||
        !hasAllowedScreenshotExtension(normalized)
      ) {
        continue;
      }
      const canonical = yield* Effect.promise(async () => {
        const resolved = await NodeFSP.realpath(normalized).catch(() => undefined);
        if (
          resolved === undefined ||
          !isWithinRoot(resolved, brainRoot) ||
          !hasAllowedScreenshotExtension(resolved)
        ) {
          return undefined;
        }
        const stat = await NodeFSP.stat(resolved).catch(() => undefined);
        return stat?.isFile() ? resolved : undefined;
      });
      if (canonical === undefined) continue;
      confined.push({
        ...entry,
        path: canonical,
      });
    }
    return confined;
  },
);

function isSwarmToolName(value: unknown): value is AntigravitySwarmToolName {
  return typeof value === "string" && SWARM_TOOL_NAMES.has(value as AntigravitySwarmToolName);
}

function identifySwarmUpdate(update: {
  readonly title?: string | null;
  readonly kind?: string | null;
  readonly rawInput?: unknown;
  readonly _meta?: unknown;
}):
  | {
      readonly tool: AntigravitySwarmToolName;
      readonly action?: string;
    }
  | undefined {
  const meta = readRecord(update._meta);
  if (meta?.is_mcp_tool_call === true) return undefined;

  const antigravity = readRecord(meta?.antigravity);
  const swarmMeta = readRecord(antigravity?.swarm);
  let tool: AntigravitySwarmToolName | undefined;
  if (isSwarmToolName(swarmMeta?.tool)) {
    tool = swarmMeta.tool;
  } else {
    for (const key of ["toolName", "tool_name", "tool", "name"] as const) {
      if (isSwarmToolName(meta?.[key])) {
        tool = meta[key];
        break;
      }
    }
  }
  if (tool === undefined && typeof update.title === "string") {
    tool = SWARM_TITLE_TO_TOOL.get(update.title.trim());
  }
  if (tool === undefined) return undefined;

  if (
    (tool === "swarm" || tool === "post_message") &&
    update.kind !== undefined &&
    update.kind !== null &&
    update.kind !== "other"
  ) {
    return undefined;
  }
  if (
    tool === "read_board" &&
    update.kind !== undefined &&
    update.kind !== null &&
    update.kind !== "other" &&
    update.kind !== "read"
  ) {
    return undefined;
  }
  if (
    tool === "swarm_wait" &&
    update.kind !== undefined &&
    update.kind !== null &&
    update.kind !== "other" &&
    update.kind !== "think"
  ) {
    return undefined;
  }

  const rawInput = readRecord(update.rawInput);
  const action = nonEmptyString(swarmMeta?.action) ?? nonEmptyString(rawInput?.action);
  return { tool, ...(action === undefined ? {} : { action }) };
}

function attachSwarmSnapshot(
  rawOutput: unknown,
  snapshot: AntigravitySwarmSnapshot,
): Record<string, unknown> {
  if (Predicate.isObject(rawOutput) && !Array.isArray(rawOutput)) {
    return { ...(rawOutput as Record<string, unknown>), [AGENT_SWARM_OUTPUT_KEY]: snapshot };
  }
  if (typeof rawOutput === "string" && rawOutput.length > 0) {
    return { output: rawOutput, [AGENT_SWARM_OUTPUT_KEY]: snapshot };
  }
  return { [AGENT_SWARM_OUTPUT_KEY]: snapshot };
}

function extractRawOutputText(rawOutput: unknown): string | undefined {
  if (typeof rawOutput === "string") return rawOutput;
  const rec = readRecord(rawOutput);
  if (rec === undefined) return undefined;
  for (const key of ["output", "text", "content", "message", "body"] as const) {
    if (typeof rec[key] === "string") return rec[key];
  }
  return undefined;
}

function isFailedOrCancelledStatus(status: unknown): boolean {
  return status === "failed" || status === "cancelled" || status === "canceled";
}

function deriveSwarmState(
  workers: ReadonlyMap<string, AntigravitySwarmWorker>,
  toolStatus?: string | null,
): AntigravitySwarmState {
  if (isFailedOrCancelledStatus(toolStatus)) return "failed";
  if (toolStatus === "in_progress") return "running";
  for (const worker of workers.values()) {
    if (worker.state === "working") return "running";
  }
  return "completed";
}

interface TrackedSwarmCall {
  readonly tool: AntigravitySwarmToolName;
  action?: string | undefined;
  rawInput?: Record<string, unknown> | undefined;
}

interface SwarmSessionState {
  readonly trackedCalls: Map<string, TrackedSwarmCall>;
  readonly workers: Map<string, AntigravitySwarmWorker>;
  readonly channels: Set<string>;
  readonly messages: Array<AntigravitySwarmMessage>;
  readonly messageIndexByCallId: Map<string, number>;
  readonly screenshots: Array<AntigravitySwarmScreenshot>;
  readonly screenshotPaths: Set<string>;
  explicitTitle?: string | undefined;
  plan?: AntigravitySwarmPlan | undefined;
}

function createSwarmSessionState(): SwarmSessionState {
  return {
    trackedCalls: new Map(),
    workers: new Map(),
    channels: new Set(["main"]),
    messages: [],
    messageIndexByCallId: new Map(),
    screenshots: [],
    screenshotPaths: new Set(),
  };
}

export function makeAntigravitySwarmEnricher(options: AntigravitySwarmEnricherOptions = {}) {
  const { dataDir, getConversationId } = options;
  const sessions = new Map<string, SwarmSessionState>();

  const getSessionState = (sessionKey: string): SwarmSessionState => {
    let state = sessions.get(sessionKey);
    if (state === undefined) {
      if (sessions.size >= MAX_SWARM_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) {
          sessions.delete(oldest);
        }
      }
      state = createSwarmSessionState();
      sessions.set(sessionKey, state);
    }
    return state;
  };

  const addChannel = (session: SwarmSessionState, channel: string) => {
    if (session.channels.has(channel) || session.channels.size >= MAX_SWARM_CHANNELS) {
      return;
    }
    session.channels.add(channel);
  };

  const upsertWorker = (session: SwarmSessionState, next: AntigravitySwarmWorker) => {
    const existing = session.workers.get(next.name);
    if (existing === undefined && session.workers.size >= MAX_SWARM_WORKERS) {
      return;
    }
    const rawTask = next.task ?? existing?.task;
    session.workers.set(next.name, {
      name: next.name,
      ...(next.role !== undefined
        ? { role: next.role }
        : existing?.role !== undefined
          ? { role: existing.role }
          : {}),
      ...(next.model !== undefined
        ? { model: next.model }
        : existing?.model !== undefined
          ? { model: existing.model }
          : {}),
      state: next.state,
      ...(next.conversationId !== undefined
        ? { conversationId: next.conversationId }
        : existing?.conversationId !== undefined
          ? { conversationId: existing.conversationId }
          : {}),
      ...(rawTask !== undefined ? { task: truncateSwarmText(rawTask, MAX_SWARM_TASK_CHARS) } : {}),
    });
  };

  const pushMessage = (
    session: SwarmSessionState,
    message: AntigravitySwarmMessage,
    callId?: string,
  ) => {
    const boundedMessage: AntigravitySwarmMessage = {
      ...message,
      body: truncateSwarmText(message.body, MAX_SWARM_BODY_CHARS),
    };
    if (callId !== undefined) {
      const existingIdx = session.messageIndexByCallId.get(callId);
      if (existingIdx !== undefined && session.messages[existingIdx] !== undefined) {
        session.messages[existingIdx] = boundedMessage;
        return;
      }
      const isBoardEntry = callId.startsWith("board:");
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        const candidate = session.messages[i]!;
        if (
          candidate.sender === boundedMessage.sender &&
          candidate.channel === boundedMessage.channel &&
          candidate.body === boundedMessage.body
        ) {
          if (isBoardEntry) {
            session.messages[i] = boundedMessage;
          }
          session.messageIndexByCallId.set(callId, i);
          return;
        }
      }
    }
    session.messages.push(boundedMessage);
    if (callId !== undefined) {
      session.messageIndexByCallId.set(callId, session.messages.length - 1);
    }
    if (session.messages.length > MAX_SWARM_MESSAGES) {
      const overflow = session.messages.length - MAX_SWARM_MESSAGES;
      session.messages.splice(0, overflow);
      for (const [id, idx] of session.messageIndexByCallId) {
        const shifted = idx - overflow;
        if (shifted < 0) {
          session.messageIndexByCallId.delete(id);
        } else {
          session.messageIndexByCallId.set(id, shifted);
        }
      }
    }
  };

  const pushScreenshots = (
    session: SwarmSessionState,
    entries: ReadonlyArray<AntigravitySwarmScreenshot>,
  ) => {
    for (const entry of entries) {
      if (session.screenshotPaths.has(entry.path)) continue;
      session.screenshotPaths.add(entry.path);
      session.screenshots.push(entry);
    }
    if (session.screenshots.length > MAX_SWARM_SCREENSHOTS) {
      const removed = session.screenshots.splice(
        0,
        session.screenshots.length - MAX_SWARM_SCREENSHOTS,
      );
      for (const item of removed) {
        session.screenshotPaths.delete(item.path);
      }
    }
  };

  const enrich = Effect.fnUntraced(function* (
    notification: EffectAcpSchema.SessionNotification,
  ): Effect.fn.Return<EffectAcpSchema.SessionNotification> {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }

    const conversationId = nonEmptyString(notification.sessionId) ?? getConversationId?.();
    const sessionKey = conversationId ?? "__default__";
    const existingSession = sessions.get(sessionKey);

    const incomingInput = readRecord(update.rawInput);
    let tracked = existingSession?.trackedCalls.get(update.toolCallId);
    let session: SwarmSessionState;
    if (tracked === undefined) {
      const identified = identifySwarmUpdate(update);
      if (identified === undefined) {
        return notification;
      }
      session = existingSession ?? getSessionState(sessionKey);
      tracked = {
        tool: identified.tool,
        ...(identified.action === undefined ? {} : { action: identified.action }),
        ...(incomingInput === undefined ? {} : { rawInput: incomingInput }),
      };
      if (session.trackedCalls.size >= MAX_SWARM_TRACKED_CALLS) {
        const oldest = session.trackedCalls.keys().next().value;
        if (oldest !== undefined) {
          session.trackedCalls.delete(oldest);
        }
      }
      session.trackedCalls.set(update.toolCallId, tracked);
    } else {
      session = existingSession!;
      if (incomingInput !== undefined) {
        tracked.rawInput =
          tracked.rawInput === undefined
            ? incomingInput
            : { ...tracked.rawInput, ...incomingInput };
        const nextAction = nonEmptyString(incomingInput.action);
        if (nextAction !== undefined) {
          tracked.action = nextAction;
        }
      }
    }

    const effectiveInput = tracked.rawInput;
    const rawOutput = update.rawOutput;
    const rawOutputRecord = readRecord(rawOutput);
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const isFailedOrCancelled = isFailedOrCancelledStatus(update.status);

    const candidateScreenshots: Array<AntigravitySwarmScreenshot> = [];

    const diskMemberNames = new Set<string>();
    if (dataDir !== undefined && conversationId !== undefined) {
      const diskPlan = yield* readAntigravitySwarmPlan(dataDir, conversationId);
      if (diskPlan !== undefined) {
        session.plan = diskPlan;
      }
      const diskMembers = yield* readAntigravitySwarmMembers(dataDir, conversationId);
      for (const member of diskMembers) {
        diskMemberNames.add(member.name);
        upsertWorker(session, member);
      }
      const diskBoard = yield* readAntigravitySwarmBoard(dataDir, conversationId);
      for (let idx = 0; idx < diskBoard.length; idx += 1) {
        const entry = diskBoard[idx]!;
        addChannel(session, entry.channel);
        const dedupeKey = entry.id !== undefined ? `board:${entry.id}` : `board-idx:${idx}`;
        pushMessage(session, entry, dedupeKey);
        candidateScreenshots.push(
          ...parseSwarmScreenshotsFromText(entry.body, {
            workerName: entry.sender,
            channel: entry.channel,
            ...(entry.timestamp === undefined ? {} : { timestamp: entry.timestamp }),
          }),
        );
      }
    }

    if (tracked.tool === "swarm") {
      if (!isFailedOrCancelled) {
        const action = tracked.action?.toLowerCase();
        switch (action) {
          case "title": {
            const nextTitle = nonEmptyString(effectiveInput?.title);
            if (nextTitle !== undefined) {
              session.explicitTitle = nextTitle;
            }
            break;
          }
          case "add": {
            const baseName = cleanHandle(effectiveInput?.name);
            const model =
              nonEmptyString(rawOutputRecord?.model) ?? nonEmptyString(effectiveInput?.model);
            const childConvId =
              nonEmptyString(rawOutputRecord?.conversation_id) ??
              nonEmptyString(rawOutputRecord?.conversationId);
            const tasksLen = Array.isArray(effectiveInput?.tasks) ? effectiveInput.tasks.length : 0;
            const nCount =
              typeof effectiveInput?.n === "number" && Number.isFinite(effectiveInput.n)
                ? Math.trunc(effectiveInput.n)
                : 0;
            const count = Math.min(Math.max(tasksLen, nCount), MAX_SWARM_BATCH_ADD);
            const resolvedState = (name: string): AntigravitySwarmWorkerState =>
              diskMemberNames.has(name)
                ? (session.workers.get(name)?.state ?? "working")
                : "working";
            if (baseName !== undefined) {
              if (count > 1) {
                for (let index = 1; index <= count; index += 1) {
                  const workerName = `${baseName}-${index}`;
                  upsertWorker(session, {
                    name: workerName,
                    ...(model === undefined ? {} : { model }),
                    state: resolvedState(workerName),
                  });
                }
              } else {
                upsertWorker(session, {
                  name: baseName,
                  ...(model === undefined ? {} : { model }),
                  state: resolvedState(baseName),
                  ...(childConvId === undefined ? {} : { conversationId: childConvId }),
                });
              }
            }
            break;
          }
          case "kill": {
            const targetName = cleanHandle(effectiveInput?.name);
            if (targetName !== undefined) {
              upsertWorker(session, { name: targetName, state: "killed" });
            }
            break;
          }
          case "model": {
            const targetName = cleanHandle(effectiveInput?.name);
            const model = nonEmptyString(effectiveInput?.model);
            if (model !== undefined) {
              if (targetName === "all") {
                for (const existing of session.workers.values()) {
                  if (existing.state !== "killed") {
                    upsertWorker(session, { ...existing, model });
                  }
                }
              } else if (targetName !== undefined && targetName.toLowerCase() !== "coordinator") {
                const existing = session.workers.get(targetName);
                upsertWorker(session, {
                  name: targetName,
                  state: existing?.state ?? "waiting",
                  model,
                });
              }
            }
            break;
          }
          case "channel": {
            const op = nonEmptyString(effectiveInput?.op)?.toLowerCase();
            const ch = cleanChannel(effectiveInput?.channel);
            if (ch !== undefined) {
              if (op === "delete" || op === "remove") {
                if (ch !== "main") session.channels.delete(ch);
              } else {
                addChannel(session, ch);
              }
            }
            break;
          }
          default:
            break;
        }
      }
    } else if (tracked.tool === "post_message") {
      const ch = cleanChannel(effectiveInput?.channel) ?? "main";
      addChannel(session, ch);
      const sender =
        cleanHandle(effectiveInput?.sender) ??
        cleanHandle(effectiveInput?.author) ??
        cleanHandle(effectiveInput?.from) ??
        "coordinator";
      const body =
        nonEmptyString(effectiveInput?.message) ??
        nonEmptyString(effectiveInput?.text) ??
        nonEmptyString(effectiveInput?.body) ??
        nonEmptyString(effectiveInput?.content);
      if (body !== undefined) {
        pushMessage(
          session,
          {
            id: update.toolCallId,
            sender,
            channel: ch,
            body,
            timestamp: nowIso,
          },
          update.toolCallId,
        );
        candidateScreenshots.push(
          ...parseSwarmScreenshotsFromText(body, {
            workerName: sender,
            channel: ch,
            timestamp: nowIso,
          }),
        );
      }
    } else if (tracked.tool === "read_board") {
      const ch = cleanChannel(effectiveInput?.channel);
      if (ch !== undefined && ch !== "*") {
        addChannel(session, ch);
      }
      if (Array.isArray(rawOutputRecord?.messages)) {
        for (const item of rawOutputRecord.messages) {
          const msg = readRecord(item);
          if (msg === undefined) continue;
          const body =
            nonEmptyString(msg.text) ??
            nonEmptyString(msg.message) ??
            nonEmptyString(msg.body) ??
            nonEmptyString(msg.content);
          if (body === undefined) continue;
          const boundedBody = truncateSwarmText(body, MAX_SWARM_BODY_CHARS);
          const sender =
            cleanHandle(msg.author) ?? cleanHandle(msg.from) ?? cleanHandle(msg.sender) ?? "worker";
          const msgChannel = cleanChannel(msg.channel) ?? (ch && ch !== "*" ? ch : "main");
          const msgId = nonEmptyString(msg.id);
          const timestamp = nonEmptyString(msg.timestamp);
          addChannel(session, msgChannel);
          const isDuplicate =
            msgId !== undefined
              ? session.messages.some((existing) => existing.id === msgId)
              : session.messages.some(
                  (existing) =>
                    existing.id === undefined &&
                    existing.sender === sender &&
                    existing.channel === msgChannel &&
                    existing.body === boundedBody &&
                    existing.timestamp === timestamp,
                );
          if (!isDuplicate) {
            pushMessage(session, {
              ...(msgId === undefined ? {} : { id: msgId }),
              sender,
              channel: msgChannel,
              body: boundedBody,
              ...(timestamp === undefined ? {} : { timestamp }),
            });
          }
          candidateScreenshots.push(
            ...parseSwarmScreenshotsFromText(body, {
              workerName: sender,
              channel: msgChannel,
              timestamp: timestamp ?? nowIso,
            }),
          );
        }
      } else {
        const outputText = extractRawOutputText(rawOutput);
        if (outputText !== undefined) {
          candidateScreenshots.push(
            ...parseSwarmScreenshotsFromText(outputText, {
              channel: ch && ch !== "*" ? ch : "main",
              timestamp: nowIso,
            }),
          );
        }
      }
    }

    if (dataDir !== undefined && candidateScreenshots.length > 0) {
      const confined = yield* confineSwarmScreenshots(candidateScreenshots, dataDir);
      pushScreenshots(session, confined);
    }

    const planTasks = session.plan?.tasks ?? {};
    const workerList: Array<AntigravitySwarmWorker> = [...session.workers.values()].map(
      (worker) => {
        const task = Object.hasOwn(planTasks, worker.name) ? planTasks[worker.name] : worker.task;
        return task === undefined
          ? worker
          : { ...worker, task: truncateSwarmText(task, MAX_SWARM_TASK_CHARS) };
      },
    );

    const isTerminal = update.status === "completed" || isFailedOrCancelled;
    if (isTerminal) {
      session.trackedCalls.delete(update.toolCallId);
    }

    const snapshot: AntigravitySwarmSnapshot = {
      callId: update.toolCallId,
      ...(conversationId === undefined ? {} : { conversationId }),
      title: session.explicitTitle ?? session.plan?.goal?.title ?? "Swarm",
      ...(session.plan?.goal === undefined ? {} : { goal: session.plan.goal }),
      tasks: { ...planTasks },
      threads: session.plan?.threads ?? [],
      workers: workerList,
      messages: [...session.messages],
      screenshots: [...session.screenshots],
      channels: [...session.channels],
      state: deriveSwarmState(session.workers, update.status),
      updatedAt: nowIso,
    };

    return {
      ...notification,
      update: {
        ...update,
        rawOutput: attachSwarmSnapshot(update.rawOutput, snapshot),
      },
    };
  });

  return {
    enrich,
    clear(sessionId?: string) {
      if (sessionId !== undefined) {
        sessions.delete(sessionId);
        return;
      }
      sessions.clear();
    },
  };
}
