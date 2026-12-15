import * as Predicate from "effect/Predicate";

export type AgentWorkflowAgentState = "working" | "done" | "failed" | "cancelled";
export type AgentWorkflowPhaseStatus = "pending" | "running" | "done" | "failed";
export type AgentWorkflowRunState = "running" | "completed" | "failed";

export type AgentWorkflowAgent = {
  id: string;
  role: string;
  agentType: string;
  state: AgentWorkflowAgentState;
  conversationId?: string;
  result?: string;
  phase?: string;
};

export type AgentWorkflowPhase = {
  name: string;
  status: AgentWorkflowPhaseStatus;
  logs: Array<string>;
  agents: Array<AgentWorkflowAgent>;
};

export type AgentWorkflowSnapshot = {
  callId: string;
  conversationId?: string;
  stepIndex?: number;
  description: string;
  state: AgentWorkflowRunState;
  startedAt?: number;
  settledAt?: number;
  durationSeconds?: number;
  currentPhase?: string;
  phases: Array<AgentWorkflowPhase>;
  agents: Array<AgentWorkflowAgent>;
  logs: Array<string>;
  output?: string;
  logPath?: string;
};

export const AGENT_WORKFLOW_OUTPUT_KEY = "__harpiaWorkflow";

const MAX_RETAINED_LOGS = 200;
const MAX_PHASES = 64;
const MAX_AGENTS = 200;
const MAX_OUTPUT_CHARS = 16_384;
const MAX_RESULT_PREVIEW_CHARS = 1024;
const PHASE_CALL_MARKER = "phase(";
const PHASE_KEYWORDS = ["name", "title", "label"] as const;
const TASK_LOG_PATH_RE = /Task logs are available at:\s*(?:file:\/\/)?([^\s\r\n]+)/i;
const encoder = new TextEncoder();

function serializedByteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export function compactWorkflowSnapshotToBudget(
  snapshot: AgentWorkflowSnapshot,
  maxBytes: number,
): AgentWorkflowSnapshot {
  if (serializedByteLength(snapshot) <= maxBytes) return snapshot;

  const current: AgentWorkflowSnapshot = {
    ...snapshot,
    logs: [...snapshot.logs],
    phases: snapshot.phases.map((phase) => ({
      ...phase,
      logs: [...phase.logs],
      agents: phase.agents.map((agent) => ({ ...agent })),
    })),
    agents: snapshot.agents.map((agent) => ({ ...agent })),
  };

  while (
    serializedByteLength(current) > maxBytes &&
    (current.logs.length > 0 || current.phases.some((phase) => phase.logs.length > 0))
  ) {
    if (current.logs.length > 0) {
      const nextLen = Math.floor(current.logs.length / 2);
      current.logs = nextLen === 0 ? [] : current.logs.slice(-nextLen);
    }
    for (const phase of current.phases) {
      if (phase.logs.length > 0) {
        const nextLen = Math.floor(phase.logs.length / 2);
        phase.logs = nextLen === 0 ? [] : phase.logs.slice(-nextLen);
      }
    }
  }

  while (serializedByteLength(current) > maxBytes && current.output !== undefined) {
    const nextLen = Math.floor(current.output.length / 2);
    if (nextLen < 32) {
      delete current.output;
    } else {
      current.output = current.output.slice(-nextLen);
    }
  }

  for (const limit of [256, 128, 64, 0]) {
    if (serializedByteLength(current) <= maxBytes) break;
    const shortenAgent = (agent: AgentWorkflowAgent) => {
      if (agent.result === undefined) return;
      if (limit === 0) {
        delete agent.result;
      } else if (agent.result.length > limit) {
        agent.result = `${agent.result.slice(0, limit)}…`;
      }
    };
    for (const agent of current.agents) shortenAgent(agent);
    for (const phase of current.phases) {
      for (const agent of phase.agents) shortenAgent(agent);
    }
  }

  return current;
}

function isAsciiIdentChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

/**
 * Statically extracts declared `phase(...)` names from a Python workflow script,
 * matching the Rust extractor: single/multi-line calls, positional or keyword
 * (`name=`/`title=`/`label=`) args, `f`/`r`/`u` prefixes, ignoring `#` comments
 * and `{interpolation}` templates.
 */
export function extractDeclaredWorkflowPhasesFromScript(script: string): Array<string> {
  if (!script) return [];
  const uncommented = script
    .split(/\r?\n/)
    .map((line) => (line.trimStart().startsWith("#") ? "" : line))
    .join("\n");

  const phases: Array<string> = [];
  const seen = new Set<string>();
  let cursor = 0;

  while (cursor < uncommented.length) {
    const abs = uncommented.indexOf(PHASE_CALL_MARKER, cursor);
    if (abs === -1) break;

    if (abs > 0 && isAsciiIdentChar(uncommented.charCodeAt(abs - 1))) {
      cursor = abs + PHASE_CALL_MARKER.length;
      continue;
    }

    const afterStart = abs + PHASE_CALL_MARKER.length;
    let s = uncommented.slice(afterStart).trimStart();

    for (const kw of PHASE_KEYWORDS) {
      if (s.startsWith(kw)) {
        const restKw = s.slice(kw.length).trimStart();
        if (restKw.startsWith("=")) {
          s = restKw.slice(1).trimStart();
          break;
        }
      }
    }

    while (s.length >= 2) {
      const first = s[0];
      const next = s[1];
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
        s = s.slice(1);
        continue;
      }
      break;
    }

    const quote = s[0];
    if (quote === '"' || quote === "'") {
      const inner = s.slice(1);
      let endIdx = -1;
      let escaped = false;
      for (let i = 0; i < inner.length; i++) {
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
      if (endIdx >= 0) {
        const rawName = inner.slice(0, endIdx).trim();
        // Skip f-string interpolation templates like `f"Stage {i}"` so they never stick as pending.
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

export function detectWorkflowLogTerminalState(content: string): "completed" | "failed" | null {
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

  if (sawFailed) return "failed";
  if (sawCompletedBanner || sawOutputHeader) return "completed";
  return null;
}

function normalizeAgentState(raw: unknown): AgentWorkflowAgentState {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "done" || s === "completed" || s === "success" || s === "succeeded") return "done";
  if (s === "failed" || s === "error" || s === "errored") return "failed";
  if (s === "cancelled" || s === "canceled" || s === "stopped") return "cancelled";
  return "working";
}

function normalizePhaseStatus(raw: unknown): AgentWorkflowPhaseStatus {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "done" || s === "completed") return "done";
  if (s === "running" || s === "active") return "running";
  if (s === "failed" || s === "error") return "failed";
  return "pending";
}

function normalizeRunState(raw: unknown): AgentWorkflowRunState {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "completed" || s === "done" || s === "success") return "completed";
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

function parseWorkflowAgentLine(
  line: string,
  currentPhase: string | undefined,
): AgentWorkflowAgent | undefined {
  if (!line.startsWith("[agent:")) return undefined;
  const afterPrefix = line.slice("[agent:".length);
  const bracketEnd = afterPrefix.indexOf("]");
  if (bracketEnd === -1) return undefined;

  const agentType = afterPrefix.slice(0, bracketEnd).trim() || "self";
  const rest = afterPrefix.slice(bracketEnd + 1).trim();
  const colonIdx = rest.indexOf(":");
  if (colonIdx === -1) return undefined;

  const role = rest.slice(0, colonIdx).trim();
  if (!role) return undefined;

  const statusAndMore = rest.slice(colonIdx + 1).trim();
  const wsMatch = /\s/.exec(statusAndMore);
  const rawState = (wsMatch ? statusAndMore.slice(0, wsMatch.index) : statusAndMore).replace(
    /:+$/,
    "",
  );
  const state = normalizeAgentState(rawState);
  const remainder = wsMatch ? statusAndMore.slice(wsMatch.index).trim() : "";

  let conversationId: string | undefined;
  let result: string | undefined;

  if (remainder.startsWith("(")) {
    const afterParen = remainder.slice(1);
    const closeIdx = afterParen.indexOf(")");
    if (closeIdx !== -1) {
      const cid = afterParen.slice(0, closeIdx).trim();
      if (cid) conversationId = cid;
      const afterClose = afterParen.slice(closeIdx + 1).trim();
      const cleaned = (afterClose.startsWith(":") ? afterClose.slice(1) : afterClose).trim();
      if (cleaned) result = cleaned;
    } else if (remainder) {
      result = remainder;
    }
  } else if (remainder) {
    result = remainder;
  }

  if (result !== undefined && result.length > MAX_RESULT_PREVIEW_CHARS) {
    result = `${result.slice(0, MAX_RESULT_PREVIEW_CHARS)}…`;
  }

  const id = conversationId ?? (currentPhase ? `${currentPhase}::${role}` : role);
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

export function parseWorkflowLogText(
  content: string,
  state: AgentWorkflowRunState,
  declaredPhases?: ReadonlyArray<string>,
): Pick<AgentWorkflowSnapshot, "currentPhase" | "phases" | "agents" | "logs" | "output"> {
  const phases: Array<AgentWorkflowPhase> = [];
  const phaseIndex = new Map<string, number>();
  const phaseAgentIndexes: Array<Map<string, number>> = [];
  const agents: Array<AgentWorkflowAgent> = [];
  const agentIndex = new Map<string, number>();
  const logs: Array<string> = [];
  const outLines: Array<string> = [];
  let inOutput = false;
  let activePhaseIdx: number | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    if (inOutput) {
      outLines.push(rawLine);
      continue;
    }
    const trimmed = rawLine.trim();
    if (trimmed === "Output:") {
      inOutput = true;
      continue;
    }
    if (
      !trimmed ||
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
      if (phaseName) {
        if (activePhaseIdx !== undefined) {
          const prev = phases[activePhaseIdx];
          if (prev && prev.status === "running") {
            prev.status = "done";
          }
        }
        const existingIdx = phaseIndex.get(phaseName);
        if (existingIdx !== undefined) {
          const existing = phases[existingIdx];
          if (existing) existing.status = "running";
          activePhaseIdx = existingIdx;
        } else if (phases.length < MAX_PHASES) {
          const idx = phases.length;
          phaseIndex.set(phaseName, idx);
          phases.push({ name: phaseName, status: "running", logs: [], agents: [] });
          phaseAgentIndexes.push(new Map());
          activePhaseIdx = idx;
        } else {
          activePhaseIdx = undefined;
        }
      }
      continue;
    }

    const activePhase = activePhaseIdx !== undefined ? phases[activePhaseIdx] : undefined;
    const agentEntry = parseWorkflowAgentLine(entry, activePhase?.name);
    if (agentEntry !== undefined) {
      const roleKey = `role:${agentEntry.phase ?? ""}::${agentEntry.role}`;
      const cidKey = agentEntry.conversationId ? `cid:${agentEntry.conversationId}` : undefined;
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
      } else if (agents.length < MAX_AGENTS) {
        agentIndex.set(cidKey ?? roleKey, agents.length);
        agents.push(agentEntry);
      }

      if (activePhase && activePhaseIdx !== undefined) {
        const pMap = phaseAgentIndexes[activePhaseIdx];
        if (pMap) {
          const pRoleKey = `role:${agentEntry.role}`;
          const pCidKey = agentEntry.conversationId
            ? `cid:${agentEntry.conversationId}`
            : undefined;
          let pIdx = pCidKey !== undefined ? pMap.get(pCidKey) : pMap.get(pRoleKey);
          if (pIdx === undefined && pCidKey !== undefined) {
            const roleIdx = pMap.get(pRoleKey);
            if (
              roleIdx !== undefined &&
              activePhase.agents[roleIdx]?.conversationId === undefined
            ) {
              pIdx = roleIdx;
              pMap.delete(pRoleKey);
              pMap.set(pCidKey, roleIdx);
            }
          }
          if (pIdx !== undefined) {
            activePhase.agents[pIdx] = agentEntry;
          } else if (activePhase.agents.length < MAX_AGENTS) {
            pMap.set(pCidKey ?? pRoleKey, activePhase.agents.length);
            activePhase.agents.push(agentEntry);
          }
        }
      }
      continue;
    }

    if (logs.length >= MAX_RETAINED_LOGS) logs.shift();
    logs.push(entry);
    if (activePhase) {
      if (activePhase.logs.length >= MAX_RETAINED_LOGS) activePhase.logs.shift();
      activePhase.logs.push(entry);
    }
  }

  const activePhase = activePhaseIdx !== undefined ? phases[activePhaseIdx] : undefined;
  const currentPhase = activePhase?.name;
  if (activePhase && state !== "running") {
    activePhase.status = state === "failed" ? "failed" : "done";
  }

  if (declaredPhases) {
    for (const declared of declaredPhases) {
      if (phases.length >= MAX_PHASES) break;
      if (!phaseIndex.has(declared)) {
        phaseIndex.set(declared, phases.length);
        phases.push({ name: declared, status: "pending", logs: [], agents: [] });
      }
    }
  }

  const rawOutText = outLines.join("\n").trim();
  const outText =
    rawOutText.length > MAX_OUTPUT_CHARS ? rawOutText.slice(-MAX_OUTPUT_CHARS) : rawOutText;
  return {
    ...(currentPhase !== undefined ? { currentPhase } : {}),
    phases,
    agents,
    logs,
    ...(outText ? { output: outText } : {}),
  };
}

export function isAgentWorkflowToolName(name: string | null | undefined): boolean {
  if (typeof name !== "string") return false;
  const lower = name.trim().toLowerCase();
  return (
    lower === "run_workflow" ||
    lower === "run run_workflow" ||
    lower === "running run_workflow" ||
    lower === "run workflow" ||
    lower.startsWith("workflow:") ||
    lower.endsWith(":run_workflow") ||
    lower.endsWith(".run_workflow") ||
    lower.endsWith("__run_workflow")
  );
}

function coerceAgent(raw: unknown, idx: number): AgentWorkflowAgent | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const role =
    typeof raw.role === "string" && raw.role.trim() ? raw.role.trim() : `Agent ${idx + 1}`;
  const rawResult = typeof raw.result === "string" && raw.result ? raw.result : undefined;
  const result =
    rawResult !== undefined && rawResult.length > MAX_RESULT_PREVIEW_CHARS
      ? `${rawResult.slice(0, MAX_RESULT_PREVIEW_CHARS)}…`
      : rawResult;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : `agent-${idx}-${role}`,
    role,
    agentType: typeof raw.agentType === "string" && raw.agentType ? raw.agentType : "self",
    state: normalizeAgentState(raw.state),
    ...(typeof raw.conversationId === "string" && raw.conversationId
      ? { conversationId: raw.conversationId }
      : {}),
    ...(result !== undefined ? { result } : {}),
    ...(typeof raw.phase === "string" && raw.phase ? { phase: raw.phase } : {}),
  };
}

function coercePhase(raw: unknown, idx: number): AgentWorkflowPhase | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const name =
    typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : `Phase ${idx + 1}`;
  const logs = Array.isArray(raw.logs)
    ? raw.logs.slice(-MAX_RETAINED_LOGS).map((l) => String(l))
    : [];
  const agents = Array.isArray(raw.agents)
    ? raw.agents
        .slice(0, MAX_AGENTS)
        .map((a, i) => coerceAgent(a, i))
        .filter((a): a is AgentWorkflowAgent => a !== undefined)
    : [];
  return {
    name,
    status: normalizePhaseStatus(raw.status),
    logs,
    agents,
  };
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

export function readAgentWorkflowSnapshot(
  raw: unknown,
  fallback?: { callId?: string; description?: string; state?: unknown },
): AgentWorkflowSnapshot | undefined {
  if (!Predicate.isObject(raw)) return undefined;
  const hasSnapshotField =
    typeof raw.callId === "string" ||
    typeof raw.description === "string" ||
    Array.isArray(raw.phases) ||
    Array.isArray(raw.agents) ||
    Array.isArray(raw.logs);
  if (!hasSnapshotField) return undefined;

  const callId =
    (typeof raw.callId === "string" && raw.callId.trim()) || fallback?.callId || "workflow";
  const description =
    (typeof raw.description === "string" && raw.description.trim()) ||
    fallback?.description ||
    "Workflow";
  const phases = Array.isArray(raw.phases)
    ? raw.phases
        .slice(0, MAX_PHASES)
        .map((p, i) => coercePhase(p, i))
        .filter((p): p is AgentWorkflowPhase => p !== undefined)
    : [];
  const agents = Array.isArray(raw.agents)
    ? raw.agents
        .slice(0, MAX_AGENTS)
        .map((a, i) => coerceAgent(a, i))
        .filter((a): a is AgentWorkflowAgent => a !== undefined)
    : [];
  const logs = Array.isArray(raw.logs)
    ? raw.logs.slice(-MAX_RETAINED_LOGS).map((l) => String(l))
    : [];
  const rawOutput = typeof raw.output === "string" && raw.output ? raw.output : undefined;
  const output =
    rawOutput !== undefined && rawOutput.length > MAX_OUTPUT_CHARS
      ? rawOutput.slice(-MAX_OUTPUT_CHARS)
      : rawOutput;
  const startedAt = toEpochMs(raw.startedAt);
  const settledAt = toEpochMs(raw.settledAt);
  const rawState = raw.state !== undefined ? normalizeRunState(raw.state) : undefined;
  const fallbackState =
    fallback?.state !== undefined ? normalizeRunState(fallback.state) : undefined;
  let state: AgentWorkflowRunState = rawState ?? fallbackState ?? "running";
  if (fallbackState === "failed") {
    state = "failed";
  } else if (state === "running" && fallbackState === "completed") {
    state = "completed";
  }
  if (state !== "running") {
    const settledPhaseStatus: AgentWorkflowPhaseStatus = state === "failed" ? "failed" : "done";
    for (const phase of phases) {
      if (phase.status === "running") {
        phase.status = settledPhaseStatus;
      }
    }
  }

  return {
    callId,
    ...(typeof raw.conversationId === "string" && raw.conversationId
      ? { conversationId: raw.conversationId }
      : {}),
    ...(typeof raw.stepIndex === "number" && Number.isFinite(raw.stepIndex)
      ? { stepIndex: raw.stepIndex }
      : {}),
    description,
    state,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
    ...(typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds)
      ? { durationSeconds: raw.durationSeconds }
      : {}),
    ...(typeof raw.currentPhase === "string" && raw.currentPhase
      ? { currentPhase: raw.currentPhase }
      : {}),
    phases,
    agents,
    logs,
    ...(output !== undefined ? { output } : {}),
    ...(typeof raw.logPath === "string" && raw.logPath ? { logPath: raw.logPath } : {}),
  };
}

function findStructuredSnapshot(value: unknown): unknown {
  if (!Predicate.isObject(value) || Array.isArray(value)) return undefined;
  if (
    Object.hasOwn(value, AGENT_WORKFLOW_OUTPUT_KEY) &&
    Predicate.isObject(value[AGENT_WORKFLOW_OUTPUT_KEY])
  ) {
    return value[AGENT_WORKFLOW_OUTPUT_KEY];
  }
  return undefined;
}

function extractTextFromOutput(value: unknown, depth = 0): string {
  if (depth > 4 || value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (!Predicate.isObject(entry)) return "";
        if (typeof entry.text === "string") return entry.text;
        if (Predicate.isObject(entry.text) && typeof entry.text.text === "string") {
          return entry.text.text;
        }
        return extractTextFromOutput(entry.content, depth + 1);
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  if (Predicate.isObject(value)) {
    if (typeof value.output === "string") return value.output;
    if (typeof value.text === "string") return value.text;
    if (value.content !== undefined) return extractTextFromOutput(value.content, depth + 1);
    if (value.structuredContent !== undefined) {
      return extractTextFromOutput(value.structuredContent, depth + 1);
    }
  }
  return "";
}

function outputIndicatesError(value: unknown): boolean {
  if (!Predicate.isObject(value)) return false;
  return value.isError === true || value.is_error === true || value.error != null;
}

function extractLogPath(text: string): string | undefined {
  const match = TASK_LOG_PATH_RE.exec(text);
  const raw = match?.[1]?.trim();
  if (!raw) return undefined;
  return raw.replace(/[).,;]+$/, "");
}

export function agentWorkflowFromToolItem(item: {
  readonly id: string;
  readonly toolName: string | null | undefined;
  readonly status: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly startedAt?: unknown;
  readonly updatedAt?: unknown;
  readonly detail?: unknown;
}): AgentWorkflowSnapshot | undefined {
  const inputRec = Predicate.isObject(item.input) ? item.input : {};
  const description =
    (typeof inputRec.Description === "string" && inputRec.Description.trim()) ||
    (typeof inputRec.description === "string" && inputRec.description.trim()) ||
    "Workflow";

  const structuredRaw = findStructuredSnapshot(item.output);
  if (structuredRaw !== undefined) {
    const snap = readAgentWorkflowSnapshot(structuredRaw, {
      callId: item.id,
      description,
      state: outputIndicatesError(item.output) ? "failed" : item.status,
    });
    if (snap !== undefined) return snap;
  }

  if (!isAgentWorkflowToolName(item.toolName)) return undefined;

  const outputText = extractTextFromOutput(item.output);
  const scriptText =
    typeof inputRec.Script === "string"
      ? inputRec.Script
      : typeof inputRec.script === "string"
        ? inputRec.script
        : "";
  const declaredPhases = scriptText ? extractDeclaredWorkflowPhasesFromScript(scriptText) : [];

  const terminalFromLog = outputText ? detectWorkflowLogTerminalState(outputText) : null;
  let state: AgentWorkflowRunState = outputIndicatesError(item.output)
    ? "failed"
    : normalizeRunState(item.status);
  if (terminalFromLog === "failed") {
    state = "failed";
  } else if (state === "running" && terminalFromLog === "completed") {
    state = "completed";
  }

  const parsed = outputText
    ? parseWorkflowLogText(outputText, state, declaredPhases)
    : {
        phases: declaredPhases.slice(0, MAX_PHASES).map((name) => ({
          name,
          status: "pending" as const,
          logs: [],
          agents: [],
        })),
        agents: [],
        logs: [],
      };

  const logPath = outputText ? extractLogPath(outputText) : undefined;
  const startedAt = toEpochMs(item.startedAt);
  const settledAt = state !== "running" ? toEpochMs(item.updatedAt) : undefined;

  return {
    callId: item.id,
    description,
    state,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
    ...parsed,
    ...(logPath !== undefined ? { logPath } : {}),
  };
}
