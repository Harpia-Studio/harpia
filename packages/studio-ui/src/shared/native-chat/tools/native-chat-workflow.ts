import {
  isToolCallBlock,
  isToolResultBlock,
  type NativeChatBlock,
  type NativeChatToolCallBlock,
  type NativeChatToolResultBlock
} from '../native-chat-types'
import { pairNativeChatToolResults } from './native-chat-tool-pairing'

export type NativeChatWorkflowAgentState = 'working' | 'done' | 'failed' | 'cancelled'
export type NativeChatWorkflowPhaseStatus = 'pending' | 'running' | 'done' | 'failed'
export type NativeChatWorkflowRunState = 'running' | 'completed' | 'failed'

export type NativeChatWorkflowAgent = {
  id: string
  role: string
  agentType: string
  state: NativeChatWorkflowAgentState
  conversationId?: string
  result?: string
  phase?: string
}

export type NativeChatWorkflowPhase = {
  name: string
  status: NativeChatWorkflowPhaseStatus
  logs: string[]
  agents: NativeChatWorkflowAgent[]
}

export type NativeChatWorkflowSnapshot = {
  callId: string
  conversationId?: string
  stepIndex?: number
  description: string
  state: NativeChatWorkflowRunState
  startedAt?: number
  settledAt?: number
  durationSeconds?: number
  currentPhase?: string
  phases: NativeChatWorkflowPhase[]
  agents: NativeChatWorkflowAgent[]
  logs: string[]
  output?: string
  logPath?: string
}

function normalizeAgentState(raw: unknown): NativeChatWorkflowAgentState {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'done' || s === 'completed' || s === 'success') return 'done'
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'cancelled' || s === 'canceled' || s === 'stopped') return 'cancelled'
  return 'working'
}

function normalizePhaseStatus(raw: unknown): NativeChatWorkflowPhaseStatus {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'done' || s === 'completed') return 'done'
  if (s === 'running' || s === 'active') return 'running'
  if (s === 'failed' || s === 'error') return 'failed'
  return 'pending'
}

function normalizeRunState(raw: unknown): NativeChatWorkflowRunState {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'completed' || s === 'done' || s === 'success') return 'completed'
  if (s === 'failed' || s === 'error') return 'failed'
  return 'running'
}

function coerceAgent(raw: unknown, idx: number): NativeChatWorkflowAgent | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const role = typeof rec.role === 'string' && rec.role.trim() ? rec.role.trim() : `Agent ${idx + 1}`
  return {
    id: typeof rec.id === 'string' && rec.id ? rec.id : `agent-${idx}-${role}`,
    role,
    agentType: typeof rec.agentType === 'string' && rec.agentType ? rec.agentType : 'self',
    state: normalizeAgentState(rec.state),
    ...(typeof rec.conversationId === 'string' && rec.conversationId
      ? { conversationId: rec.conversationId }
      : {}),
    ...(typeof rec.result === 'string' && rec.result ? { result: rec.result } : {}),
    ...(typeof rec.phase === 'string' && rec.phase ? { phase: rec.phase } : {})
  }
}

function coercePhase(raw: unknown, idx: number): NativeChatWorkflowPhase | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `Phase ${idx + 1}`
  const logs = Array.isArray(rec.logs) ? rec.logs.map((l) => String(l)) : []
  const agents = Array.isArray(rec.agents)
    ? rec.agents
        .map((a, i) => coerceAgent(a, i))
        .filter((a): a is NativeChatWorkflowAgent => a !== null)
    : []
  return {
    name,
    status: normalizePhaseStatus(rec.status),
    logs,
    agents
  }
}

/** Fallback parser when a `run_workflow` tool call is rendered without a pre-parsed `__harpiaWorkflow` snapshot. */
function parseFallbackWorkflowOutput(
  output: string,
  state: NativeChatWorkflowRunState
): Pick<NativeChatWorkflowSnapshot, 'currentPhase' | 'phases' | 'agents' | 'logs' | 'output'> {
  const phases: NativeChatWorkflowPhase[] = []
  const phaseIndex = new Map<string, number>()
  const agents: NativeChatWorkflowAgent[] = []
  const agentIndex = new Map<string, number>()
  const logs: string[] = []
  const outLines: string[] = []
  let inOutput = false

  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim()
    if (inOutput) {
      outLines.push(rawLine)
      continue
    }
    if (trimmed === 'Output:') {
      inOutput = true
      continue
    }
    if (
      !trimmed ||
      trimmed === 'Logs:' ||
      trimmed.startsWith('Duration:') ||
      (trimmed.startsWith('Workflow "') &&
        (trimmed.endsWith('completed.') || trimmed.endsWith('failed.')))
    ) {
      continue
    }
    const entry = trimmed.startsWith('- ') ? trimmed.slice(2) : trimmed
    if (entry.startsWith('[phase]')) {
      const phaseName = entry.slice('[phase]'.length).trim()
      if (phaseName) {
        for (const p of phases) {
          if (p.status === 'running' && p.name !== phaseName) {
            p.status = 'done'
          }
        }
        const existingIdx = phaseIndex.get(phaseName)
        if (existingIdx !== undefined) {
          const existing = phases[existingIdx]
          if (existing) existing.status = 'running'
        } else {
          phaseIndex.set(phaseName, phases.length)
          phases.push({ name: phaseName, status: 'running', logs: [], agents: [] })
        }
      }
      continue
    }
    const agentMatch = /^\[agent:([^\]]+)\]\s*([^:]+):\s*(\S+)(?:\s*\(([^)]+)\))?(?::\s*(.*))?$/.exec(
      entry
    )
    if (agentMatch) {
      const [, rawType = 'self', rawRole = 'Agent', rawState = 'working', rawConv, rawResult] =
        agentMatch
      const role = rawRole.trim()
      const agentType = rawType.trim()
      const convId = rawConv?.trim()
      const resultText = rawResult?.trim()
      const currentPhase = phases[phases.length - 1]
      const agentKey = convId || `${currentPhase?.name ?? 'root'}::${role}`
      const agent: NativeChatWorkflowAgent = {
        id: agentKey,
        agentType,
        role,
        state: normalizeAgentState(rawState),
        ...(convId ? { conversationId: convId } : {}),
        ...(resultText ? { result: resultText } : {}),
        ...(currentPhase ? { phase: currentPhase.name } : {})
      }
      const existingAgentIdx = agentIndex.get(agentKey)
      if (existingAgentIdx !== undefined) {
        agents[existingAgentIdx] = agent
      } else {
        agentIndex.set(agentKey, agents.length)
        agents.push(agent)
      }
      if (currentPhase) {
        const pIdx = currentPhase.agents.findIndex((a) => a.id === agentKey)
        if (pIdx >= 0) {
          currentPhase.agents[pIdx] = agent
        } else {
          currentPhase.agents.push(agent)
        }
      }
      continue
    }
    logs.push(entry)
    const currentPhase = phases[phases.length - 1]
    if (currentPhase) currentPhase.logs.push(entry)
  }

  const last = phases[phases.length - 1]
  if (last && state !== 'running') {
    last.status = state === 'failed' ? 'failed' : 'done'
  }
  const outText = outLines.join('\n').trim()
  return {
    currentPhase: last?.name,
    phases,
    agents,
    logs,
    ...(outText ? { output: outText } : {})
  }
}

export function isAntigravityWorkflowToolCall(block: NativeChatBlock): block is NativeChatToolCallBlock {
  return isToolCallBlock(block) && block.name === 'run_workflow'
}

const workflowSnapshotCache = new WeakMap<
  NativeChatToolCallBlock,
  { result: NativeChatToolResultBlock | undefined; snapshot: NativeChatWorkflowSnapshot | null }
>()

export function extractNativeChatWorkflow(
  block: NativeChatToolCallBlock,
  result?: NativeChatToolResultBlock
): NativeChatWorkflowSnapshot | null {
  if (block.name !== 'run_workflow') return null
  const cached = workflowSnapshotCache.get(block)
  if (cached && cached.result === result) {
    return cached.snapshot
  }
  const snapshot = computeNativeChatWorkflow(block, result)
  workflowSnapshotCache.set(block, { result, snapshot })
  return snapshot
}

function computeNativeChatWorkflow(
  block: NativeChatToolCallBlock,
  result?: NativeChatToolResultBlock
): NativeChatWorkflowSnapshot | null {
  const inputRec =
    block.input && typeof block.input === 'object'
      ? (block.input as Record<string, unknown>)
      : {}
  const snap =
    inputRec.__harpiaWorkflow && typeof inputRec.__harpiaWorkflow === 'object'
      ? (inputRec.__harpiaWorkflow as Record<string, unknown>)
      : null

  const callId = block.callId ?? (typeof snap?.callId === 'string' ? snap.callId : 'workflow')
  const description =
    (typeof snap?.description === 'string' && snap.description.trim()) ||
    (typeof inputRec.Description === 'string' && inputRec.Description.trim()) ||
    (typeof inputRec.description === 'string' && inputRec.description.trim()) ||
    'Workflow'

  if (snap) {
    const phases = Array.isArray(snap.phases)
      ? snap.phases
          .map((p, i) => coercePhase(p, i))
          .filter((p): p is NativeChatWorkflowPhase => p !== null)
      : []
    const agents = Array.isArray(snap.agents)
      ? snap.agents
          .map((a, i) => coerceAgent(a, i))
          .filter((a): a is NativeChatWorkflowAgent => a !== null)
      : []
    const logs = Array.isArray(snap.logs) ? snap.logs.map((l) => String(l)) : []
    return {
      callId,
      ...(typeof snap.conversationId === 'string' && snap.conversationId
        ? { conversationId: snap.conversationId }
        : {}),
      ...(typeof snap.stepIndex === 'number' ? { stepIndex: snap.stepIndex } : {}),
      description,
      state: normalizeRunState(snap.state ?? block.state),
      ...(typeof snap.startedAt === 'number' ? { startedAt: snap.startedAt } : {}),
      ...(typeof snap.settledAt === 'number' ? { settledAt: snap.settledAt } : {}),
      ...(typeof snap.durationSeconds === 'number' ? { durationSeconds: snap.durationSeconds } : {}),
      ...(typeof snap.currentPhase === 'string' && snap.currentPhase
        ? { currentPhase: snap.currentPhase }
        : {}),
      phases,
      agents,
      logs,
      ...(typeof snap.output === 'string' && snap.output ? { output: snap.output } : {}),
      ...(typeof snap.logPath === 'string' && snap.logPath ? { logPath: snap.logPath } : {})
    }
  }

  const state: NativeChatWorkflowRunState =
    block.state === 'failed' || result?.isError
      ? 'failed'
      : block.state === 'completed' || result !== undefined
        ? 'completed'
        : 'running'
  const fallback = result?.output
    ? parseFallbackWorkflowOutput(result.output, state)
    : { currentPhase: undefined, phases: [], agents: [], logs: [], output: undefined }

  return {
    callId,
    description,
    state,
    ...fallback
  }
}

const NO_WORKFLOWS: NativeChatWorkflowSnapshot[] = []

export function partitionWorkflowToolBlocks(blocks: readonly NativeChatBlock[]): {
  workflows: NativeChatWorkflowSnapshot[]
  remainingBlocks: NativeChatBlock[]
} {
  // Fast path: zero allocations when no run_workflow tool call is present in this run.
  let hasWorkflow = false
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (b && isAntigravityWorkflowToolCall(b)) {
      hasWorkflow = true
      break
    }
  }
  if (!hasWorkflow) {
    return { workflows: NO_WORKFLOWS, remainingBlocks: blocks as NativeChatBlock[] }
  }
  const { resultByCall, pairedResults } = pairNativeChatToolResults(blocks)
  const workflows: NativeChatWorkflowSnapshot[] = []
  const consumedResults = new Set<NativeChatBlock>()
  const remainingBlocks: NativeChatBlock[] = []

  for (const block of blocks) {
    if (isAntigravityWorkflowToolCall(block)) {
      const paired = resultByCall.get(block)
      const snapshot = extractNativeChatWorkflow(block, paired)
      if (snapshot) {
        workflows.push(snapshot)
        if (paired && pairedResults.has(paired)) {
          consumedResults.add(paired)
        }
        continue
      }
    }
    if (isToolResultBlock(block) && consumedResults.has(block)) {
      continue
    }
    remainingBlocks.push(block)
  }

  return { workflows, remainingBlocks }
}
