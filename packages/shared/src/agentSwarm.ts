import * as Predicate from "effect/Predicate";

export const AGENT_SWARM_OUTPUT_KEY = "__harpiaSwarm";

export type AgentSwarmWorkerState = "working" | "waiting" | "stopped" | "killed";

export type AgentSwarmGoal = {
  title: string;
  line?: string;
};

export type AgentSwarmThreadGroup = {
  id: string;
  title: string;
  goal?: string;
  tasks: Array<string>;
};

export type AgentSwarmWorker = {
  name: string;
  model?: string;
  state: AgentSwarmWorkerState;
  task?: string;
  conversationId?: string;
};

export type AgentSwarmMessage = {
  sender?: string;
  channel?: string;
  body: string;
  timestamp?: string;
};

export type AgentSwarmScreenshot = {
  path: string;
  caption: string;
  workerName?: string;
};

export type AgentSwarmSnapshot = {
  callId: string;
  conversationId?: string;
  title: string;
  goal?: AgentSwarmGoal;
  tasks: Record<string, string>;
  threads: Array<AgentSwarmThreadGroup>;
  workers: Array<AgentSwarmWorker>;
  messages: Array<AgentSwarmMessage>;
  screenshots: Array<AgentSwarmScreenshot>;
  channels: Array<string>;
  state: "running" | "completed" | "failed";
  updatedAt?: number;
};

const SCREENSHOT_PREFIX_RE = /^screenshot:/i;
const SCREENSHOT_PREFIX_LEN = "Screenshot:".length;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const FORBIDDEN_TASK_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SWARM_WORKERS = 64;
const MAX_SWARM_MESSAGES = 50;
const MAX_SWARM_SCREENSHOTS = 30;
const MAX_SWARM_CHANNELS = 64;
const MAX_SWARM_THREADS = 32;
const MAX_SWARM_TASKS = 64;
const MAX_MESSAGE_BODY_CHARS = 4_096;
const MAX_SCREENSHOT_CAPTION_CHARS = 512;
const MAX_TASK_CHARS = 1_024;
const encoder = new TextEncoder();

function serializedByteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export function compactSwarmSnapshotToBudget(
  snapshot: AgentSwarmSnapshot,
  maxBytes: number,
): AgentSwarmSnapshot {
  if (serializedByteLength(snapshot) <= maxBytes) return snapshot;

  const current: AgentSwarmSnapshot = {
    ...snapshot,
    tasks: { ...snapshot.tasks },
    threads: snapshot.threads.map((thread) => ({ ...thread, tasks: [...thread.tasks] })),
    workers: snapshot.workers.map((worker) => ({ ...worker })),
    messages: snapshot.messages.map((message) => ({ ...message })),
    screenshots: snapshot.screenshots.map((shot) => ({ ...shot })),
    channels: [...snapshot.channels],
  };

  while (serializedByteLength(current) > maxBytes && current.messages.length > 1) {
    const nextLen = Math.floor(current.messages.length / 2);
    current.messages = current.messages.slice(-Math.max(1, nextLen));
  }

  for (const limit of [1024, 512, 256, 128]) {
    if (serializedByteLength(current) <= maxBytes) break;
    for (const message of current.messages) {
      if (message.body.length > limit) {
        message.body = `${message.body.slice(0, limit)}…`;
      }
    }
  }

  if (serializedByteLength(current) > maxBytes && current.messages.length > 0) {
    current.messages = [];
  }

  while (serializedByteLength(current) > maxBytes && current.screenshots.length > 0) {
    const nextLen = Math.floor(current.screenshots.length / 2);
    current.screenshots = nextLen === 0 ? [] : current.screenshots.slice(-nextLen);
  }

  for (const limit of [512, 256, 128, 64]) {
    if (serializedByteLength(current) <= maxBytes) break;
    for (const [key, value] of Object.entries(current.tasks)) {
      if (value.length > limit) {
        current.tasks[key] = `${value.slice(0, limit)}…`;
      }
    }
    for (const worker of current.workers) {
      if (worker.task !== undefined && worker.task.length > limit) {
        worker.task = `${worker.task.slice(0, limit)}…`;
      }
    }
    for (const thread of current.threads) {
      thread.tasks = thread.tasks.map((task) =>
        task.length > limit ? `${task.slice(0, limit)}…` : task,
      );
    }
  }

  return current;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (Predicate.isObject(value) && typeof value.epochMillis === "number") {
    return Number.isFinite(value.epochMillis) ? value.epochMillis : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function normalizeWorkerState(raw: unknown): AgentSwarmWorkerState {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "working" || s === "running" || s === "active") return "working";
  if (s === "stopped" || s === "paused") return "stopped";
  if (s === "killed" || s === "terminated" || s === "dead") return "killed";
  return "waiting";
}

function normalizeRunState(raw: unknown): AgentSwarmSnapshot["state"] {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "completed" || s === "done" || s === "success" || s === "idle") return "completed";
  if (
    s === "failed" ||
    s === "error" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "interrupted"
  ) {
    return "failed";
  }
  return "running";
}

function outputIndicatesError(value: unknown): boolean {
  if (!Predicate.isObject(value)) return false;
  return value.isError === true || value.is_error === true || value.error != null;
}

function coerceGoal(raw: unknown): AgentSwarmGoal | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) return undefined;
  const line = typeof raw.line === "string" ? raw.line.trim() : "";
  return {
    title,
    ...(line ? { line } : {}),
  };
}

function coerceTasks(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {};
  const tasks: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || FORBIDDEN_TASK_KEYS.has(trimmedKey) || typeof value !== "string") continue;
    const trimmedValue = value.trim();
    if (trimmedValue) {
      tasks[trimmedKey] =
        trimmedValue.length > MAX_TASK_CHARS ? trimmedValue.slice(0, MAX_TASK_CHARS) : trimmedValue;
      count += 1;
      if (count >= MAX_SWARM_TASKS) break;
    }
  }
  return tasks;
}

function coerceThreadGroup(raw: unknown, idx: number): AgentSwarmThreadGroup | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
  const rawTitle = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!rawId && !rawTitle) return undefined;
  const goal = typeof raw.goal === "string" && raw.goal.trim() ? raw.goal.trim() : undefined;
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks
        .slice(0, MAX_SWARM_TASKS)
        .map((task) => (typeof task === "string" ? task.trim() : ""))
        .filter((task) => task.length > 0 && !FORBIDDEN_TASK_KEYS.has(task))
        .map((task) => (task.length > MAX_TASK_CHARS ? task.slice(0, MAX_TASK_CHARS) : task))
    : [];
  return {
    id: rawId || `thread-${idx + 1}`,
    title: rawTitle || rawId,
    ...(goal !== undefined ? { goal } : {}),
    tasks,
  };
}

function coerceWorker(raw: unknown): AgentSwarmWorker | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return undefined;
  const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
  const rawTask = typeof raw.task === "string" && raw.task.trim() ? raw.task.trim() : undefined;
  const task =
    rawTask !== undefined && rawTask.length > MAX_TASK_CHARS
      ? rawTask.slice(0, MAX_TASK_CHARS)
      : rawTask;
  const conversationId =
    typeof raw.conversationId === "string" && raw.conversationId.trim()
      ? raw.conversationId.trim()
      : undefined;
  return {
    name,
    ...(model !== undefined ? { model } : {}),
    state: normalizeWorkerState(raw.state),
    ...(task !== undefined ? { task } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
  };
}

function pathBasename(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts.at(-1)?.trim() || filePath;
}

function coerceMessage(raw: unknown): AgentSwarmMessage | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const rawBody =
    typeof raw.body === "string" && raw.body.trim().length > 0
      ? raw.body
      : typeof raw.text === "string" && raw.text.trim().length > 0
        ? raw.text
        : undefined;
  if (rawBody === undefined) return undefined;
  const sender =
    typeof raw.sender === "string" && raw.sender.trim()
      ? raw.sender.trim()
      : typeof raw.author === "string" && raw.author.trim()
        ? raw.author.trim()
        : undefined;
  const rawChannel =
    typeof raw.channel === "string" ? raw.channel.trim().replace(/^#+/, "").trim() : "";
  const channel = rawChannel.length > 0 ? rawChannel : undefined;
  const timestamp =
    typeof raw.timestamp === "string" && raw.timestamp.trim() ? raw.timestamp.trim() : undefined;
  const body =
    rawBody.length > MAX_MESSAGE_BODY_CHARS ? rawBody.slice(0, MAX_MESSAGE_BODY_CHARS) : rawBody;
  return {
    ...(sender !== undefined ? { sender } : {}),
    ...(channel !== undefined ? { channel } : {}),
    body,
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function coerceScreenshot(raw: unknown): AgentSwarmScreenshot | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const path = typeof raw.path === "string" ? raw.path.trim() : "";
  if (!path) return undefined;
  const rawCaption = typeof raw.caption === "string" ? raw.caption.trim() : "";
  const fullCaption = rawCaption || pathBasename(path);
  const caption =
    fullCaption.length > MAX_SCREENSHOT_CAPTION_CHARS
      ? fullCaption.slice(0, MAX_SCREENSHOT_CAPTION_CHARS)
      : fullCaption;
  const workerName =
    typeof raw.workerName === "string" && raw.workerName.trim()
      ? raw.workerName.trim()
      : typeof raw.author === "string" && raw.author.trim()
        ? raw.author.trim()
        : undefined;
  return {
    path,
    caption,
    ...(workerName !== undefined ? { workerName } : {}),
  };
}

function coerceChannels(raw: unknown): Array<string> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const channels: Array<string> = [];
  for (const entry of raw.slice(0, MAX_SWARM_CHANNELS * 4)) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim().replace(/^#+/, "").trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      channels.push(trimmed);
      if (channels.length >= MAX_SWARM_CHANNELS) break;
    }
  }
  return channels;
}

export function parseSwarmPlanJson(raw: unknown): {
  goal?: AgentSwarmGoal;
  tasks: Record<string, string>;
  threads: Array<AgentSwarmThreadGroup>;
} | null {
  let parsed: unknown = raw;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!isPlainRecord(parsed)) return null;

  const goal = coerceGoal(parsed.goal);
  const tasks = coerceTasks(parsed.tasks);
  const threads = Array.isArray(parsed.threads)
    ? parsed.threads
        .slice(0, MAX_SWARM_THREADS)
        .map((thread, idx) => coerceThreadGroup(thread, idx))
        .filter((thread): thread is AgentSwarmThreadGroup => thread !== undefined)
    : [];

  if (goal === undefined && Object.keys(tasks).length === 0 && threads.length === 0) {
    return null;
  }

  return {
    ...(goal !== undefined ? { goal } : {}),
    tasks,
    threads,
  };
}

export function extractSwarmScreenshotsFromText(
  text: string,
  workerName?: string,
): Array<AgentSwarmScreenshot> {
  if (!text) return [];
  const normalizedWorker = workerName?.trim() || undefined;
  const screenshots: Array<AgentSwarmScreenshot> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !SCREENSHOT_PREFIX_RE.test(trimmed)) continue;
    const rest = trimmed.slice(SCREENSHOT_PREFIX_LEN);
    const pipeIdx = rest.indexOf("|");
    if (pipeIdx === -1) continue;
    const path = rest.slice(0, pipeIdx).trim();
    const rawCaption = rest.slice(pipeIdx + 1).trim();
    if (!path || !rawCaption) continue;
    if (!path.startsWith("/") && !WINDOWS_ABS_PATH_RE.test(path)) continue;
    const caption =
      rawCaption.length > MAX_SCREENSHOT_CAPTION_CHARS
        ? rawCaption.slice(0, MAX_SCREENSHOT_CAPTION_CHARS)
        : rawCaption;
    screenshots.push({
      path,
      caption,
      ...(normalizedWorker !== undefined ? { workerName: normalizedWorker } : {}),
    });
    if (screenshots.length >= MAX_SWARM_SCREENSHOTS) break;
  }

  return screenshots;
}

export function readAgentSwarmSnapshot(
  raw: unknown,
  fallback?: { callId?: string; title?: string; state?: unknown },
): AgentSwarmSnapshot | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const hasSnapshotField =
    typeof raw.callId === "string" ||
    typeof raw.title === "string" ||
    isPlainRecord(raw.goal) ||
    isPlainRecord(raw.tasks) ||
    Array.isArray(raw.threads) ||
    Array.isArray(raw.workers) ||
    Array.isArray(raw.messages) ||
    Array.isArray(raw.screenshots) ||
    Array.isArray(raw.channels);
  if (!hasSnapshotField) return undefined;

  const goal = coerceGoal(raw.goal);
  const tasks = coerceTasks(raw.tasks);
  const threads = Array.isArray(raw.threads)
    ? raw.threads
        .slice(0, MAX_SWARM_THREADS)
        .map((thread, idx) => coerceThreadGroup(thread, idx))
        .filter((thread): thread is AgentSwarmThreadGroup => thread !== undefined)
    : [];
  const workers = Array.isArray(raw.workers)
    ? raw.workers
        .slice(0, MAX_SWARM_WORKERS)
        .map((worker) => coerceWorker(worker))
        .filter((worker): worker is AgentSwarmWorker => worker !== undefined)
    : [];
  const messages = Array.isArray(raw.messages)
    ? raw.messages
        .slice(-MAX_SWARM_MESSAGES)
        .map((message) => coerceMessage(message))
        .filter((message): message is AgentSwarmMessage => message !== undefined)
    : [];
  const screenshots = Array.isArray(raw.screenshots)
    ? raw.screenshots
        .slice(-MAX_SWARM_SCREENSHOTS)
        .map((shot) => coerceScreenshot(shot))
        .filter((shot): shot is AgentSwarmScreenshot => shot !== undefined)
    : [];
  const channels = coerceChannels(raw.channels);

  const callId =
    (typeof raw.callId === "string" && raw.callId.trim()) || fallback?.callId || "swarm";
  const conversationId =
    typeof raw.conversationId === "string" && raw.conversationId.trim()
      ? raw.conversationId.trim()
      : undefined;
  const title =
    (typeof raw.title === "string" && raw.title.trim()) ||
    fallback?.title ||
    goal?.title ||
    "Swarm";
  const updatedAt = toEpochMs(raw.updatedAt);
  const rawState = raw.state !== undefined ? normalizeRunState(raw.state) : undefined;
  const fallbackState =
    fallback?.state !== undefined ? normalizeRunState(fallback.state) : undefined;
  const state: AgentSwarmSnapshot["state"] =
    fallbackState === "failed" ? "failed" : (rawState ?? fallbackState ?? "running");

  return {
    callId,
    ...(conversationId !== undefined ? { conversationId } : {}),
    title,
    ...(goal !== undefined ? { goal } : {}),
    tasks,
    threads,
    workers,
    messages,
    screenshots,
    channels,
    state,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function findStructuredSnapshot(value: unknown): unknown {
  if (!Predicate.isObject(value) || Array.isArray(value)) return undefined;
  if (
    Object.hasOwn(value, AGENT_SWARM_OUTPUT_KEY) &&
    isPlainRecord(value[AGENT_SWARM_OUTPUT_KEY])
  ) {
    return value[AGENT_SWARM_OUTPUT_KEY];
  }
  return undefined;
}

export function agentSwarmFromToolItem(item: {
  readonly id: string;
  readonly toolName?: string | null | undefined;
  readonly status: string;
  readonly input?: unknown;
  readonly output?: unknown;
}): AgentSwarmSnapshot | undefined {
  const structuredRaw = findStructuredSnapshot(item.output);
  if (structuredRaw === undefined) return undefined;

  const inputRec = isPlainRecord(item.input) ? item.input : {};
  const fallbackTitle =
    (typeof inputRec.title === "string" && inputRec.title.trim()) ||
    (typeof inputRec.Title === "string" && inputRec.Title.trim()) ||
    undefined;

  return readAgentSwarmSnapshot(structuredRaw, {
    callId: item.id,
    ...(fallbackTitle !== undefined ? { title: fallbackTitle } : {}),
    state: outputIndicatesError(item.output) ? "failed" : item.status,
  });
}
