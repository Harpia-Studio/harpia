import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import {
  AI_VAULT_SESSION_DELETE_REJECTION_CODES,
  type AiVaultDeleteSessionArgs,
  type AiVaultDeleteSessionResult,
  type AiVaultSessionDeleteRejectionCode
} from '../../shared/ai-vault/contracts/ai-vault-session-deletion'
import type {
  AiVaultSessionHandoffArgs,
  AiVaultSessionHandoffResult
} from '../../shared/ai-vault/contracts/ai-vault-session-handoff'
import {
  isAiVaultTitleAgent,
  type AiVaultSessionTitle,
  type AiVaultSessionTitlesArgs,
  type AiVaultSessionTitlesResult
} from '../../shared/ai-vault/contracts/ai-vault-session-title'
import {
  AI_VAULT_AGENTS,
  isAiVaultAgent,
  type AiVaultAgent,
  type AiVaultFirstUserPromptArgs,
  type AiVaultFirstUserPromptResult,
  type AiVaultListArgs,
  type AiVaultListResult,
  type AiVaultScanIssue,
  type AiVaultSession,
  type AiVaultSessionPreviewMessage,
  type AiVaultSubagentListArgs,
  type AiVaultSubagentListResult
} from '../../shared/ai-vault/contracts/ai-vault-types'
import type {
  AiVaultPrepareSessionResumeRequest,
  AiVaultPrepareSessionResumeResult
} from '../../shared/ai-vault/resume/ai-vault-resume-preparation'
import type {
  AiVaultScanProgress,
  AiVaultScanProgressUpdate
} from '../../shared/ai-vault/scanning/ai-vault-scan-progress'
import type {
  AiVaultSearchHit,
  AiVaultSearchRequest,
  AiVaultSearchResponse,
  AiVaultSearchStatus
} from '../../shared/ai-vault/search/ai-vault-search-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  getCurrentLocalPlatform,
  type ExecutionHostId,
  type ExecutionHostScope
} from '../../shared/execution-host/execution-host'
import type {
  OrchestrationSessionWorker,
  OrchestrationSessionWorkerActivity,
  OrchestrationSessionWorkerState
} from '../../shared/orchestration-session-workers'
import type { WorkerApprovalPayload } from '../../shared/orchestration/approvals/worker-approval-payload'
import type { WorkerDockEntry, WorkerDockSnapshot } from '../../shared/orchestration/dock/worker-dock'
import type { OrchestrationWorkerApprovalEntry } from '../../shared/orchestration/orchestration-crew'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = ['aiVault'] as const

const RUNTIME_ID = 'harpia-local-runtime'
let rpcCounter = 0

export interface OrchestrationStreamCallbacks {
  onResponse: (response: RuntimeRpcResponse<unknown>) => void
  onBinary?: (bytes: Uint8Array) => void
  onError?: (error: { code: string; message: string }) => void
  onClose?: () => void
}

export interface AiVaultRuntimeClientLike {
  environmentId?: string
  pairingRevision?: number
  call?: (
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; force?: boolean; expectedConnectionEpoch?: number }
  ) => Promise<RuntimeRpcResponse<unknown>>
}

function nextRpcId(): string {
  rpcCounter += 1
  return `orch-vault-rpc-${rpcCounter}`
}

function ok<TResult>(result: TResult): RuntimeRpcResponse<TResult> {
  return {
    id: nextRpcId(),
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: nextRpcId(),
    ok: false,
    error: { code, message },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return String(error)
}

function normalizeAgent(raw: unknown): AiVaultAgent {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (isAiVaultAgent(s)) return s
  if (s === 'claude-code') return 'claude'
  return 'claude'
}

function normalizePreviewRole(raw: unknown): AiVaultSessionPreviewMessage['role'] {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'user' || s === 'assistant' || s === 'system' || s === 'tool') {
    return s
  }
  return 'unknown'
}

function normalizeExecutionHostIdInput(raw: unknown): ExecutionHostId {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (
      trimmed === LOCAL_EXECUTION_HOST_ID ||
      trimmed.startsWith('ssh:') ||
      trimmed.startsWith('runtime:')
    ) {
      return trimmed as ExecutionHostId
    }
  }
  return LOCAL_EXECUTION_HOST_ID
}

function mapRawSessionToUi(
  raw: unknown,
  executionHostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
): AiVaultSession {
  const rec = asRecord(raw)
  const agent = normalizeAgent(rec.agent ?? rec.provider)
  const sessionId =
    asString(rec.sessionId) ?? asString(rec.id) ?? `session-${Date.now()}`
  const filePath = asString(rec.filePath) ?? asString(rec.path) ?? ''
  const nowIso = new Date().toISOString()
  const updatedAt = asString(rec.updatedAt) ?? asString(rec.modifiedAt) ?? nowIso
  const createdAt = asString(rec.createdAt) ?? updatedAt
  const modifiedAt = asString(rec.modifiedAt) ?? updatedAt
  const title = asString(rec.title) ?? asString(rec.firstUserPrompt) ?? sessionId
  const rawPreviews = Array.isArray(rec.previewMessages) ? rec.previewMessages : []
  const previewMessages: AiVaultSessionPreviewMessage[] = rawPreviews.map((item) => {
    const p = asRecord(item)
    return {
      role: normalizePreviewRole(p.role),
      text: typeof p.text === 'string' ? p.text : '',
      timestamp: asString(p.timestamp)
    }
  })
  const defaultResume =
    agent === 'codex'
      ? `codex resume ${sessionId}`
      : agent === 'opencode' || agent === 'opencode2'
        ? `opencode --session ${sessionId}`
        : `${agent} --resume ${sessionId}`

  const titleKind =
    rec.titleKind === 'named' || rec.titleKind === 'fallback' ? rec.titleKind : undefined
  const firstUserPrompt =
    typeof rec.firstUserPrompt === 'string' ? rec.firstUserPrompt : undefined
  const lastUserPrompt =
    typeof rec.lastUserPrompt === 'string' ? rec.lastUserPrompt : undefined

  return {
    id: asString(rec.id) ?? `${agent}:${sessionId}`,
    executionHostId,
    executionHostPlatform: getCurrentLocalPlatform(),
    agent,
    sessionId,
    title,
    ...(titleKind ? { titleKind } : {}),
    cwd: asString(rec.cwd) ?? asString(rec.workspacePath),
    branch: asString(rec.branch),
    model: asString(rec.model),
    filePath,
    codexHome: asString(rec.codexHome),
    createdAt,
    updatedAt,
    modifiedAt,
    messageCount: Math.max(0, Math.floor(asNumber(rec.messageCount, previewMessages.length))),
    totalTokens: Math.max(0, Math.floor(asNumber(rec.totalTokens, 0))),
    previewMessages,
    ...(firstUserPrompt !== undefined ? { firstUserPrompt } : {}),
    ...(lastUserPrompt !== undefined ? { lastUserPrompt } : {}),
    queuedMessageCount: Math.max(0, Math.floor(asNumber(rec.queuedMessageCount, 0))),
    subagentTranscriptCount: Math.max(0, Math.floor(asNumber(rec.subagentTranscriptCount, 0))),
    resumeCommand: asString(rec.resumeCommand) ?? defaultResume,
    subagent: null
  }
}

function mapRawScanIssue(
  raw: unknown,
  executionHostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
): AiVaultScanIssue {
  const rec = asRecord(raw)
  const kind =
    rec.kind === 'host' || rec.kind === 'scope' || rec.kind === 'notice' ? rec.kind : 'host'
  return {
    executionHostId,
    agent: normalizeAgent(rec.agent),
    kind,
    path: asString(rec.path) ?? '',
    message: asString(rec.message) ?? 'Scan issue'
  }
}

function mapRawSearchStatus(raw: unknown): AiVaultSearchStatus {
  const rec = asRecord(raw)
  const rawPhase = asString(rec.phase)
  const phase: AiVaultSearchStatus['phase'] =
    rawPhase === 'idle' ||
    rawPhase === 'indexing' ||
    rawPhase === 'current' ||
    rawPhase === 'degraded' ||
    rawPhase === 'closed'
      ? rawPhase
      : rec.enabled === false
        ? 'closed'
        : 'current'

  const rawDegraded = Array.isArray(rec.degradedRoots) ? rec.degradedRoots : []
  const degradedRoots = rawDegraded.map((entry) => {
    const e = asRecord(entry)
    return {
      ...(asString(e.root) ? { root: asString(e.root) as string } : {}),
      reason: asString(e.reason) ?? 'unknown'
    }
  })

  const sessionsByAgent: Record<string, number> = {}
  const rawByAgent = asRecord(rec.sessionsByAgent)
  for (const [k, v] of Object.entries(rawByAgent)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      sessionsByAgent[k] = Math.floor(v)
    }
  }

  const supportedAgents = Array.isArray(rec.supportedAgents)
    ? rec.supportedAgents.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [...AI_VAULT_AGENTS]

  return {
    supportedAgents,
    supportsQoderHistory: rec.supportsQoderHistory !== false,
    supportsJcodeHistory: rec.supportsJcodeHistory !== false,
    enabled: rec.enabled !== false,
    phase,
    filesIndexed: Math.max(0, Math.floor(asNumber(rec.filesIndexed, 0))),
    filesDue: Math.max(0, Math.floor(asNumber(rec.filesDue, 0))),
    filesFailed: Math.max(0, Math.floor(asNumber(rec.filesFailed, 0))),
    messagesIndexed: Math.max(0, Math.floor(asNumber(rec.messagesIndexed, 0))),
    degradedRoots,
    lastReconcileAt:
      typeof rec.lastReconcileAt === 'number' && Number.isFinite(rec.lastReconcileAt)
        ? rec.lastReconcileAt
        : null,
    lastSweepCompletedAt:
      typeof rec.lastSweepCompletedAt === 'number' && Number.isFinite(rec.lastSweepCompletedAt)
        ? rec.lastSweepCompletedAt
        : null,
    sessionsByAgent,
    generation: Math.max(0, Math.floor(asNumber(rec.generation, 1)))
  }
}

function mapRawSearchHit(
  raw: unknown,
  executionHostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
): AiVaultSearchHit {
  const rec = asRecord(raw)
  const agent = normalizeAgent(rec.agent ?? rec.provider)
  const sessionId = asString(rec.sessionId) ?? asString(rec.id) ?? ''
  const rawSource = asRecord(rec.source)
  const rawPresence = asString(rawSource.presence)
  const presence: 'present' | 'unverifiable' | 'missing' =
    rawPresence === 'present' || rawPresence === 'unverifiable' || rawPresence === 'missing'
      ? rawPresence
      : 'present'
  const filePath = asString(rawSource.filePath) ?? asString(rec.filePath) ?? undefined
  const rawEvidence = rec.evidence ? asRecord(rec.evidence) : null
  const evidence =
    rawEvidence && typeof rawEvidence.snippet === 'string'
      ? {
          snippet: rawEvidence.snippet,
          role: normalizePreviewRole(rawEvidence.role),
          timestamp: asString(rawEvidence.timestamp)
        }
      : null
  const resumeCommand = presence === 'present' ? (asString(rec.resumeCommand) ?? undefined) : undefined

  return {
    agent,
    executionHostId,
    sessionId,
    title: asString(rec.title) ?? sessionId,
    cwd: asString(rec.cwd) ?? asString(rec.workspacePath),
    branch: asString(rec.branch),
    updatedAt: asString(rec.updatedAt),
    messageCount: Math.max(0, Math.floor(asNumber(rec.messageCount, 0))),
    score: asNumber(rec.score, 1),
    source: {
      presence,
      ...(filePath ? { filePath } : {})
    },
    evidence,
    ...(resumeCommand ? { resumeCommand } : {})
  }
}

function mapRawSearchResponse(
  raw: unknown,
  executionHostId: ExecutionHostId = LOCAL_EXECUTION_HOST_ID
): AiVaultSearchResponse {
  const rec = asRecord(raw)
  const kind = asString(rec.kind) ?? 'results'
  if (kind === 'unavailable') {
    const rawReason = asString(rec.reason)
    const reason =
      rawReason === 'disabled' ||
      rawReason === 'not-ready' ||
      rawReason === 'no-service' ||
      rawReason === 'scope-unknown' ||
      rawReason === 'unsupported-agent'
        ? rawReason
        : 'not-ready'
    return { kind: 'unavailable', reason }
  }
  if (kind === 'stale-cursor') {
    return {
      kind: 'stale-cursor',
      generation: Math.max(0, Math.floor(asNumber(rec.generation, 1)))
    }
  }
  if (kind === 'malformed-cursor') {
    return { kind: 'malformed-cursor' }
  }

  const rawHits = Array.isArray(rec.hits) ? rec.hits : []
  const rawPage = asRecord(rec.page)
  const rawTrunc = asRecord(rec.truncated)
  return {
    kind: 'results',
    hits: rawHits.map((h) => mapRawSearchHit(h, executionHostId)),
    page: {
      cursor: asString(rawPage.cursor),
      hasMore: Boolean(rawPage.hasMore)
    },
    generation: Math.max(0, Math.floor(asNumber(rec.generation, 1))),
    truncated: {
      candidates: Boolean(rawTrunc.candidates),
      snippets: Math.max(0, Math.floor(asNumber(rawTrunc.snippets, 0))),
      query: Boolean(rawTrunc.query),
      freshness: Boolean(rawTrunc.freshness)
    },
    durationMs: Math.max(0, asNumber(rec.durationMs, 0))
  }
}

function mapDeleteErrorToResult(error: unknown, agent: AiVaultAgent): AiVaultDeleteSessionResult {
  const msg = errorMessage(error)
  const low = msg.toLowerCase()
  let reason: AiVaultSessionDeleteRejectionCode | null = null
  if (low.includes('outside allowed') || low.includes('outside known')) {
    reason = 'path-outside-known-roots'
  } else if (low.includes('symlink') || low.includes('target kind') || low.includes('regular file')) {
    reason = 'unexpected-target-kind'
  } else if (low.includes('invalid') || low.includes('empty')) {
    reason = 'invalid-path'
  }
  if (reason && AI_VAULT_SESSION_DELETE_REJECTION_CODES.includes(reason)) {
    return { outcome: 'rejected', agent, reason }
  }
  return { outcome: 'failed', agent, error: msg }
}

function mapRawWorkerToSessionWorker(raw: unknown): OrchestrationSessionWorker {
  const rec = asRecord(raw)
  const rawState = asString(rec.state) ?? 'stopped'
  const state: OrchestrationSessionWorkerState =
    rawState === 'working' ||
    rawState === 'completed' ||
    rawState === 'failed' ||
    rawState === 'stopped' ||
    rawState === 'unverifiable'
      ? rawState
      : 'stopped'
  const rawActivity = asString(rec.activity) ?? 'unknown'
  const activity: OrchestrationSessionWorkerActivity =
    rawActivity === 'working' ||
    rawActivity === 'blocked' ||
    rawActivity === 'waiting' ||
    rawActivity === 'done' ||
    rawActivity === 'unknown'
      ? rawActivity
      : 'unknown'
  const rawLiveness = asString(rec.liveness)
  const liveness: 'live' | 'unverifiable' | 'exited' =
    rawLiveness === 'live' || rawLiveness === 'unverifiable' || rawLiveness === 'exited'
      ? rawLiveness
      : state === 'working'
        ? 'live'
        : 'exited'
  const dispatchId = asString(rec.dispatchId) ?? asString(rec.id) ?? ''
  const taskId = asString(rec.taskId) ?? dispatchId
  const runId = asString(rec.runId) ?? ''
  return {
    dispatchId,
    taskId,
    runId,
    title: asString(rec.title) ?? asString(rec.name) ?? taskId,
    agent: asString(rec.agent),
    state,
    activity,
    pendingQuestion: Boolean(rec.pendingQuestion),
    liveness,
    host: rec.host === 'remote' ? 'remote' : 'local',
    worktreeId: asString(rec.worktreeId),
    address: asString(rec.address) ?? asString(rec.name),
    paneKey: asString(rec.paneKey),
    chatSessionId: asString(rec.chatSessionId),
    summary: asString(rec.summary),
    startedAt: asNumber(rec.startedAt, 0),
    settledAt:
      typeof rec.settledAt === 'number' && Number.isFinite(rec.settledAt) ? rec.settledAt : null
  }
}

function mapRawWorkerToDockEntry(raw: unknown): WorkerDockEntry {
  const rec = asRecord(raw)
  const rawDockState = asString(rec.dockState) ?? asString(rec.state) ?? 'idle'
  const state: WorkerDockEntry['state'] =
    rawDockState === 'starting' ||
    rawDockState === 'running' ||
    rawDockState === 'waiting' ||
    rawDockState === 'saving' ||
    rawDockState === 'failed' ||
    rawDockState === 'unexpected' ||
    rawDockState === 'stopping' ||
    rawDockState === 'unavailable' ||
    rawDockState === 'needs-you' ||
    rawDockState === 'idle' ||
    rawDockState === 'coordinator'
      ? rawDockState
      : rawDockState === 'working'
        ? 'running'
        : 'idle'
  const dispatchId = asString(rec.dispatchId) ?? asString(rec.id) ?? ''
  return {
    kind: 'worker',
    id: asString(rec.id) ?? dispatchId,
    dispatchId,
    source: asString(rec.source) ?? 'coordinator',
    name: asString(rec.name) ?? asString(rec.address) ?? dispatchId,
    title: asString(rec.title) ?? asString(rec.name) ?? dispatchId,
    agent: asString(rec.agent),
    model: asString(rec.model),
    state,
    changedAt:
      typeof rec.changedAt === 'number' && Number.isFinite(rec.changedAt) ? rec.changedAt : null,
    startedAt:
      typeof rec.startedAt === 'number' && Number.isFinite(rec.startedAt) ? rec.startedAt : null,
    reason: asString(rec.summary),
    settlement: asString(rec.settlement),
    resultId: asString(rec.summary) ? dispatchId : null,
    stoppable: Boolean(rec.stoppable),
    ownerActionsAvailable: true
  }
}

function mapRawApprovalToPayload(raw: unknown): WorkerApprovalPayload {
  const rec = asRecord(raw)
  const approvalId = asString(rec.approvalId) ?? asString(rec.gateId) ?? asString(rec.id) ?? ''
  const rawStatus = asString(rec.status) ?? 'pending'
  const state: WorkerApprovalPayload['state'] =
    rawStatus === 'resolved' ? 'answered' : rawStatus === 'timeout' ? 'expired' : 'open'
  const handle = asString(rec.workerHandle) ?? 'worker'
  const dispatchId = asString(rec.dispatchId) ?? asString(rec.taskId) ?? approvalId
  const taskId = asString(rec.taskId) ?? dispatchId
  const question = asString(rec.question) ?? 'Worker decision required'
  const taskTitle = asString(rec.taskTitle)
  return {
    v: 1,
    approvalId,
    state,
    worker: { handle, dispatchId, taskId },
    summary: {
      title: taskTitle ?? 'Decision Gate',
      tool: 'orchestration',
      detail: question,
      reason: null
    },
    allowedActions: state === 'open' ? ['allow', 'deny'] : []
  }
}

function mapRawApprovalToCrewEntry(raw: unknown): OrchestrationWorkerApprovalEntry {
  const rec = asRecord(raw)
  const approval = mapRawApprovalToPayload(rec)
  const createdMs = asNumber(rec.createdAtMs, Date.now())
  const atIso = new Date(createdMs).toISOString()
  return {
    approval,
    at: atIso,
    askedAt: atIso,
    worker: {
      partyKey: approval.worker.handle,
      role: 'worker',
      label: approval.worker.handle,
      agentKind: 'worker',
      status: approval.state === 'open' ? 'needs-you' : 'idle',
      ...(asString(rec.taskTitle)
        ? { task: { title: asString(rec.taskTitle) as string, state: 'blocked' } }
        : {})
    }
  }
}

function buildDockSnapshotPayload(raw: unknown): WorkerDockSnapshot & {
  workers: OrchestrationSessionWorker[]
  pendingApprovals: unknown[]
  runs: unknown[]
} {
  const rec = asRecord(raw)
  const rawWorkers = Array.isArray(rec.workers) ? rec.workers : []
  const rawApprovals = Array.isArray(rec.pendingApprovals) ? rec.pendingApprovals : []
  const rawRuns = Array.isArray(rec.runs) ? rec.runs : []
  const workers = rawWorkers.map(mapRawWorkerToSessionWorker)
  const rows = rawWorkers.map(mapRawWorkerToDockEntry)
  const identities = rows.map((row) => ({
    id: row.id,
    dispatchId: row.dispatchId,
    state: row.state,
    changedAt: row.changedAt,
    ownerActionsAvailable: row.ownerActionsAvailable,
    settlement: row.settlement,
    kind: row.kind,
    hasModel: Boolean(row.model)
  }))
  return {
    revision: Math.max(1, Math.floor(asNumber(rec.revision, 1))),
    expired: Boolean(rec.expired),
    identities,
    rows,
    anchor: asString(rec.anchor),
    workers,
    pendingApprovals: rawApprovals,
    runs: rawRuns
  }
}

function mapRawScanProgress(raw: unknown): AiVaultScanProgress | null {
  const rec = asRecord(raw)
  const candidate = rec.progress && typeof rec.progress === 'object' ? asRecord(rec.progress) : rec
  const scanId = asString(candidate.scanId)
  if (!scanId) return null
  const rawStage = asString(candidate.stage)
  const stage: AiVaultScanProgress['stage'] =
    rawStage === 'finding' || rawStage === 'reading' || rawStage === 'finished'
      ? rawStage
      : 'finished'
  const rawAgents = Array.isArray(candidate.agents) ? candidate.agents : []
  const rawRead = asRecord(candidate.read)
  return {
    scanId,
    stage,
    agents: rawAgents.map((item) => {
      const a = asRecord(item)
      const aRead = asRecord(a.read)
      return {
        agent: normalizeAgent(a.agent),
        files: Math.max(0, Math.floor(asNumber(a.files, 0))),
        databases: Math.max(0, Math.floor(asNumber(a.databases, 0))),
        walking: Boolean(a.walking),
        read: {
          done: Math.max(0, Math.floor(asNumber(aRead.done, 0))),
          total: Math.max(0, Math.floor(asNumber(aRead.total, 0))),
          skipped: Math.max(0, Math.floor(asNumber(aRead.skipped, 0)))
        }
      }
    }),
    read: {
      done: Math.max(0, Math.floor(asNumber(rawRead.done, 0))),
      total: Math.max(0, Math.floor(asNumber(rawRead.total, 0))),
      skipped: Math.max(0, Math.floor(asNumber(rawRead.skipped, 0)))
    },
    contentBytesRead: Math.max(0, Math.floor(asNumber(candidate.contentBytesRead, 0))),
    startedAt: asNumber(candidate.startedAt, Date.now()),
    settledAt:
      typeof candidate.settledAt === 'number' && Number.isFinite(candidate.settledAt)
        ? candidate.settledAt
        : null
  }
}

export async function handleOrchestrationAndAiVaultRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  const p = asRecord(params)

  switch (method) {
    case 'orchestration.sessionWorkers': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.sessionWorkers',
          p
        )
        const rawWorkers = Array.isArray(res?.workers) ? res.workers : []
        return ok({
          workers: rawWorkers.map(mapRawWorkerToSessionWorker),
          workerNotices: true as const
        })
      } catch (error) {
        return err('orchestration_session_workers_failed', errorMessage(error))
      }
    }

    case 'orchestration.sessionAddress': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.sessionAddress',
          p
        )
        return ok(res)
      } catch (error) {
        return err('orchestration_session_address_failed', errorMessage(error))
      }
    }

    case 'orchestration.partyLocation': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.partyLocation',
          p
        )
        return ok(res)
      } catch (error) {
        return err('orchestration_party_location_failed', errorMessage(error))
      }
    }

    case 'orchestration.workerDockRead': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.workerDockRead',
          p
        )
        return ok(buildDockSnapshotPayload(res))
      } catch (error) {
        return err('orchestration_worker_dock_read_failed', errorMessage(error))
      }
    }

    case 'orchestration.workerDockStop':
    case 'orchestration.workerStop': {
      try {
        const res = await transport.call<Record<string, unknown>>(method, p)
        return ok(res)
      } catch (error) {
        return err('orchestration_worker_stop_failed', errorMessage(error))
      }
    }

    case 'orchestration.workerDockAcknowledge': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.workerDockAcknowledge',
          p
        )
        return ok(res)
      } catch (error) {
        return err('orchestration_worker_ack_failed', errorMessage(error))
      }
    }

    case 'orchestration.workerKeepOpen': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.workerKeepOpen',
          p
        )
        return ok(res)
      } catch (error) {
        return err('orchestration_worker_keep_open_failed', errorMessage(error))
      }
    }

    case 'orchestration.workerAutoClose': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.workerAutoClose',
          p
        )
        return ok(res)
      } catch (error) {
        return err('orchestration_worker_auto_close_failed', errorMessage(error))
      }
    }

    case 'orchestration.dispatchShow': {
      try {
        const res = await transport.call<Record<string, unknown>>('orchestration.dispatchShow', p)
        return ok(res)
      } catch (error) {
        return err('orchestration_dispatch_show_failed', errorMessage(error))
      }
    }

    case 'orchestration.approvalAnswer': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.approvalAnswer',
          p
        )
        return ok(res)
      } catch (error) {
        return err('orchestration_approval_failed', errorMessage(error))
      }
    }

    case 'orchestration.workerApprovals': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'orchestration.workerApprovals',
          p
        )
        const rawApprovals = Array.isArray(res?.approvals) ? res.approvals : []
        return ok({
          approvals: rawApprovals.map(mapRawApprovalToPayload),
          entries: rawApprovals.map(mapRawApprovalToCrewEntry)
        })
      } catch (error) {
        return err('orchestration_worker_approvals_failed', errorMessage(error))
      }
    }

    case 'agentActivity.orchestration': {
      try {
        const res = await transport.call<Record<string, unknown>>('orchestration.activity', p)
        return ok({
          runs: Array.isArray(res?.runs) ? res.runs : [],
          tasks: Array.isArray(res?.tasks) ? res.tasks : [],
          workers: Array.isArray(res?.workers)
            ? res.workers.map(mapRawWorkerToSessionWorker)
            : [],
          pendingApprovals: Array.isArray(res?.pendingApprovals) ? res.pendingApprovals : []
        })
      } catch (error) {
        return err('agent_activity_orchestration_failed', errorMessage(error))
      }
    }

    case 'aiVault.listSessions': {
      try {
        const hostId = normalizeExecutionHostIdInput(p.executionHostId)
        const res = await transport.call<Record<string, unknown>>('aiVault.listSessions', p)
        const rawSessions = Array.isArray(res?.sessions) ? res.sessions : []
        const rawIssues = Array.isArray(res?.issues) ? res.issues : []
        return ok({
          ...(asString(res?.scanId) ? { scanId: asString(res?.scanId) as string } : {}),
          ...(asString(res?.fingerprint)
            ? { fingerprint: asString(res?.fingerprint) as string }
            : {}),
          sessions: rawSessions.map((item) => mapRawSessionToUi(item, hostId)),
          total: asNumber(res?.total, rawSessions.length),
          issues: rawIssues.map((item) => mapRawScanIssue(item, hostId)),
          scannedAt: asString(res?.scannedAt) ?? new Date().toISOString()
        })
      } catch (error) {
        return err('ai_vault_list_sessions_failed', errorMessage(error))
      }
    }

    case 'aiVault.deleteSession': {
      const agent = normalizeAgent(p.agent)
      try {
        const res = await transport.call<Record<string, unknown>>('aiVault.deleteSession', p)
        if (res?.outcome === 'deleted' || res?.ok === true) {
          return ok({ outcome: 'deleted' as const })
        }
        return ok({
          outcome: 'failed' as const,
          agent,
          error: asString(res?.error) ?? 'Failed to delete session'
        })
      } catch (error) {
        return ok(mapDeleteErrorToResult(error, agent))
      }
    }

    case 'aiVault.prepareSessionResume': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'aiVault.prepareSessionResume',
          p
        )
        return ok({
          ok: res?.ok !== false,
          useRealCodexHome: Boolean(res?.useRealCodexHome),
          sessionId: asString(res?.sessionId) ?? asString(p.sessionId) ?? '',
          provider: asString(res?.provider) ?? normalizeAgent(p.agent),
          cwd: asString(res?.cwd),
          command: asString(res?.command) ?? 'claude',
          args: Array.isArray(res?.args)
            ? res.args.filter((a): a is string => typeof a === 'string')
            : [],
          filePath: asString(res?.filePath) ?? asString(p.filePath) ?? ''
        })
      } catch (error) {
        return err('ai_vault_prepare_resume_failed', errorMessage(error))
      }
    }

    case 'aiVault.prepareSessionHandoff': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'aiVault.prepareSessionHandoff',
          p
        )
        return ok({
          ok: res?.ok !== false,
          sessionId: asString(res?.sessionId) ?? asString(p.sessionId) ?? '',
          title: asString(res?.title) ?? '',
          cwd: asString(res?.cwd),
          provider: asString(res?.provider) ?? normalizeAgent(p.agent),
          handoffMarkdown: typeof res?.handoffMarkdown === 'string' ? res.handoffMarkdown : '',
          transcriptPath: asString(res?.transcriptPath) ?? undefined
        })
      } catch (error) {
        return err('ai_vault_prepare_handoff_failed', errorMessage(error))
      }
    }

    case 'aiVault.resolveSessionTitles': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'aiVault.resolveSessionTitles',
          p
        )
        if (Array.isArray(p.requests)) {
          const rawList = Array.isArray(res?.titles) ? res.titles : []
          const titles: AiVaultSessionTitle[] = rawList
            .map((item) => {
              const r = asRecord(item)
              const agentRaw = asString(r.agent)
              const sessionId = asString(r.sessionId)
              const title = asString(r.title)
              if (!sessionId || !title || !isAiVaultTitleAgent(agentRaw)) {
                return null
              }
              const kind =
                r.kind === 'named' || r.kind === 'fallback' ? r.kind : undefined
              return {
                agent: agentRaw,
                sessionId,
                title,
                ...(kind ? { kind } : {})
              }
            })
            .filter((x): x is AiVaultSessionTitle => x !== null)
          return ok({ titles })
        }
        return ok({ titles: res?.titles ?? {} })
      } catch (error) {
        return err('ai_vault_resolve_titles_failed', errorMessage(error))
      }
    }

    case 'aiVault.getFirstUserPrompt': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'aiVault.getFirstUserPrompt',
          p
        )
        return ok({
          prompt: typeof res?.prompt === 'string' ? res.prompt : null
        })
      } catch (error) {
        return err('ai_vault_first_prompt_failed', errorMessage(error))
      }
    }

    case 'aiVault.setSearchEnabled': {
      try {
        const res = await transport.call<Record<string, unknown>>('aiVault.setSearchEnabled', {
          enabled: Boolean(p.enabled)
        })
        return ok(mapRawSearchStatus(res))
      } catch (error) {
        return err('ai_vault_set_search_enabled_failed', errorMessage(error))
      }
    }

    case 'aiVault.searchStatus':
    case 'aiVault.getSearchStatus': {
      try {
        const res = await transport.call<Record<string, unknown>>('aiVault.searchStatus', p)
        return ok(mapRawSearchStatus(res))
      } catch (error) {
        return err('ai_vault_search_status_failed', errorMessage(error))
      }
    }

    case 'aiVault.clearSearchIndex': {
      try {
        const res = await transport.call<Record<string, unknown>>('aiVault.clearSearchIndex', p)
        return ok({ ok: true, status: mapRawSearchStatus(res) })
      } catch (error) {
        return err('ai_vault_clear_search_index_failed', errorMessage(error))
      }
    }

    case 'aiVault.searchSessions': {
      try {
        const res = await transport.call<Record<string, unknown>>('aiVault.searchSessions', p)
        return ok(mapRawSearchResponse(res, LOCAL_EXECUTION_HOST_ID))
      } catch (error) {
        return err('ai_vault_search_sessions_failed', errorMessage(error))
      }
    }

    case 'aiVault.getScanProgress': {
      try {
        const res = await transport.call<Record<string, unknown>>('aiVault.getScanProgress', p)
        return ok({ progress: mapRawScanProgress(res) })
      } catch (error) {
        return err('ai_vault_scan_progress_failed', errorMessage(error))
      }
    }

    case 'aiVault.listSubagentSessions': {
      try {
        const res = await transport.call<Record<string, unknown>>(
          'aiVault.listSubagentSessions',
          p
        )
        const rawSessions = Array.isArray(res?.sessions) ? res.sessions : []
        return ok({
          sessions: rawSessions.map((item) => mapRawSessionToUi(item, LOCAL_EXECUTION_HOST_ID)),
          issues: []
        })
      } catch (error) {
        return err('ai_vault_subagent_sessions_failed', errorMessage(error))
      }
    }

    case 'aiVault.cancelListSessions':
      return ok({ ok: true })

    default:
      return null
  }
}

export async function subscribeOrchestrationStream(
  method: string,
  params: unknown,
  transport: HarpiaTransport,
  callbacks: OrchestrationStreamCallbacks
): Promise<{ unsubscribe: () => void } | null> {
  const p = asRecord(params)

  if (method === 'orchestration.workerDockSubscribe') {
    let closed = false
    const emitSnapshot = async (): Promise<void> => {
      if (closed) return
      try {
        const raw = await transport.call<Record<string, unknown>>(
          'orchestration.workerDockRead',
          p
        )
        if (closed) return
        const snap = buildDockSnapshotPayload(raw)
        callbacks.onResponse(ok({ type: 'snapshot', ...snap }))
      } catch (error) {
        if (closed) return
        callbacks.onError?.({
          code: 'orchestration_worker_dock_subscribe_failed',
          message: errorMessage(error)
        })
      }
    }

    await emitSnapshot()

    const unsubProgress =
      transport.subscribe?.('orchestration.progress', () => {
        void emitSnapshot()
      }) ?? null

    return {
      unsubscribe: () => {
        closed = true
        if (typeof unsubProgress === 'function') {
          unsubProgress()
        }
        callbacks.onClose?.()
      }
    }
  }

  if (method === 'orchestration.workerApprovalsSubscribe') {
    let closed = false
    const emitApprovals = async (): Promise<void> => {
      if (closed) return
      try {
        const raw = await transport.call<Record<string, unknown>>(
          'orchestration.workerApprovals',
          p
        )
        if (closed) return
        const rawApprovals = Array.isArray(raw?.approvals) ? raw.approvals : []
        callbacks.onResponse(
          ok({
            type: 'snapshot',
            approvals: rawApprovals.map(mapRawApprovalToPayload),
            entries: rawApprovals.map(mapRawApprovalToCrewEntry)
          })
        )
      } catch (error) {
        if (closed) return
        callbacks.onError?.({
          code: 'orchestration_worker_approvals_subscribe_failed',
          message: errorMessage(error)
        })
      }
    }

    await emitApprovals()

    const unsubProgress =
      transport.subscribe?.('orchestration.progress', () => {
        void emitApprovals()
      }) ?? null

    return {
      unsubscribe: () => {
        closed = true
        if (typeof unsubProgress === 'function') {
          unsubProgress()
        }
        callbacks.onClose?.()
      }
    }
  }

  return null
}

export function createDesktopAiVaultApi(
  transport: HarpiaTransport,
  _runtimeClient?: AiVaultRuntimeClientLike
): PreloadApi['aiVault'] {
  const cancelledRequestTokens = new Set<string>()
  const scanProgressByKey = new Map<string, AiVaultScanProgress>()
  const scanProgressListeners = new Set<(update: AiVaultScanProgressUpdate) => void>()

  const publishScanProgress = (scanKey: string, progress: AiVaultScanProgress | null): void => {
    if (progress) {
      scanProgressByKey.set(scanKey, progress)
    } else {
      scanProgressByKey.delete(scanKey)
    }
    const update: AiVaultScanProgressUpdate = { scanKey, progress }
    for (const listener of scanProgressListeners) {
      try {
        listener(update)
      } catch {
        // Ignore subscriber errors during scan progress broadcast.
      }
    }
  }

  return {
    searchSessions: async (
      request: AiVaultSearchRequest,
      _executionHostScope?: ExecutionHostScope
    ): Promise<AiVaultSearchResponse> => {
      const raw = await transport.call<Record<string, unknown>>('aiVault.searchSessions', {
        query: request.query,
        limit: request.limit,
        cursor: request.cursor,
        filters: request.filters,
        scope: request.scope,
        freshness: request.freshness
      })
      return mapRawSearchResponse(raw, LOCAL_EXECUTION_HOST_ID)
    },

    searchStatus: async (
      _executionHostScope?: ExecutionHostId
    ): Promise<AiVaultSearchStatus> => {
      const raw = await transport.call<Record<string, unknown>>('aiVault.searchStatus', {})
      return mapRawSearchStatus(raw)
    },

    setSearchEnabled: async (
      _executionHostId: ExecutionHostId,
      enabled: boolean
    ): Promise<AiVaultSearchStatus> => {
      const raw = await transport.call<Record<string, unknown>>('aiVault.setSearchEnabled', {
        enabled: Boolean(enabled)
      })
      return mapRawSearchStatus(raw)
    },

    clearSearchIndex: async (): Promise<void> => {
      await transport.call('aiVault.clearSearchIndex', {})
    },

    listSessions: async (args?: AiVaultListArgs): Promise<AiVaultListResult> => {
      const requestToken = args?.requestToken ?? `scan-${Date.now()}`
      const startedAt = Date.now()
      publishScanProgress(requestToken, {
        scanId: requestToken,
        stage: 'finding',
        agents: [],
        read: { done: 0, total: 0, skipped: 0 },
        contentBytesRead: 0,
        startedAt,
        settledAt: null
      })

      const raw = await transport.call<Record<string, unknown>>('aiVault.listSessions', {
        ...(args?.limit !== undefined ? { limit: args.limit } : {}),
        ...(args?.unlimited === true ? { limit: 500 } : {}),
        ...(args?.force === true ? { force: true } : {}),
        ...(args?.scopePaths ? { scopePaths: [...args.scopePaths] } : {}),
        ...(args?.scopeOnly === true ? { scopeOnly: true } : {}),
        ...(args?.includeAntigravityIdeSessions !== undefined
          ? { includeAntigravityIdeSessions: args.includeAntigravityIdeSessions }
          : {})
      })

      if (args?.requestToken && cancelledRequestTokens.delete(args.requestToken)) {
        publishScanProgress(requestToken, null)
        return {
          sessions: [],
          issues: [],
          scannedAt: new Date().toISOString(),
          cancelled: true
        }
      }

      const rawSessions = Array.isArray(raw?.sessions) ? raw.sessions : []
      const rawIssues = Array.isArray(raw?.issues) ? raw.issues : []
      const sessions = rawSessions.map((item) =>
        mapRawSessionToUi(item, LOCAL_EXECUTION_HOST_ID)
      )
      const issues = rawIssues.map((item) => mapRawScanIssue(item, LOCAL_EXECUTION_HOST_ID))
      const scanId = asString(raw?.scanId) ?? requestToken

      const progressRaw = await transport
        .call<Record<string, unknown>>('aiVault.getScanProgress', { scanKey: scanId })
        .catch(() => null)
      const parsedProgress = mapRawScanProgress(progressRaw) ?? {
        scanId,
        stage: 'finished' as const,
        agents: [],
        read: { done: sessions.length, total: sessions.length, skipped: 0 },
        contentBytesRead: 0,
        startedAt,
        settledAt: Date.now()
      }
      publishScanProgress(requestToken, parsedProgress)

      return {
        scanId,
        ...(asString(raw?.fingerprint)
          ? { fingerprint: asString(raw?.fingerprint) as string }
          : {}),
        sessions,
        issues,
        scannedAt: asString(raw?.scannedAt) ?? new Date().toISOString()
      }
    },

    resolveSessionTitles: async (
      args: AiVaultSessionTitlesArgs
    ): Promise<AiVaultSessionTitlesResult> => {
      const raw = await transport.call<Record<string, unknown>>('aiVault.resolveSessionTitles', {
        requests: args.requests
      })
      const rawTitles = Array.isArray(raw?.titles) ? raw.titles : []
      const titles: AiVaultSessionTitle[] = rawTitles
        .map((item) => {
          const r = asRecord(item)
          const agentRaw = asString(r.agent)
          const sessionId = asString(r.sessionId)
          const title = asString(r.title)
          if (!sessionId || !title || !isAiVaultTitleAgent(agentRaw)) {
            return null
          }
          const kind = r.kind === 'named' || r.kind === 'fallback' ? r.kind : undefined
          return {
            agent: agentRaw,
            sessionId,
            title,
            ...(kind ? { kind } : {})
          }
        })
        .filter((x): x is AiVaultSessionTitle => x !== null)
      return { titles }
    },

    cancelListSessions: async (args: { requestToken: string }): Promise<void> => {
      if (args?.requestToken) {
        cancelledRequestTokens.add(args.requestToken)
      }
    },

    prepareSessionResume: async (
      args: AiVaultPrepareSessionResumeRequest
    ): Promise<AiVaultPrepareSessionResumeResult> => {
      const payload =
        'sourceChat' in args
          ? {
              sessionId: args.sourceChat.sessionId,
              workspaceId: args.sourceChat.workspaceId,
              fork: true
            }
          : {
              agent: args.agent,
              filePath: args.filePath,
              codexHome: args.codexHome,
              ...(args.sessionId ? { sessionId: args.sessionId } : {}),
              ...(args.fork !== undefined ? { fork: args.fork } : {})
            }
      const raw = await transport.call<Record<string, unknown>>(
        'aiVault.prepareSessionResume',
        payload
      )
      return {
        useRealCodexHome: Boolean(raw?.useRealCodexHome),
        ...(asString(raw?.substituteCodexHome)
          ? { substituteCodexHome: asString(raw?.substituteCodexHome) as string }
          : {})
      }
    },

    prepareSessionHandoff: async (
      args: AiVaultSessionHandoffArgs
    ): Promise<AiVaultSessionHandoffResult> => {
      const raw = await transport.call<Record<string, unknown>>('aiVault.prepareSessionHandoff', {
        agent: args.agent,
        filePath: args.filePath,
        ...(args.sessionId ? { sessionId: args.sessionId } : {})
      })
      const transcriptPath = asString(raw?.transcriptPath)
      return transcriptPath ? { transcriptPath } : {}
    },

    listSubagentSessions: async (
      args: AiVaultSubagentListArgs
    ): Promise<AiVaultSubagentListResult> => {
      const raw = await transport.call<Record<string, unknown>>('aiVault.listSubagentSessions', {
        agent: args.agent,
        parentFilePath: args.parentFilePath
      })
      const rawSessions = Array.isArray(raw?.sessions) ? raw.sessions : []
      return {
        sessions: rawSessions.map((item) => mapRawSessionToUi(item, LOCAL_EXECUTION_HOST_ID)),
        issues: []
      }
    },

    getFirstUserPrompt: async (
      args: AiVaultFirstUserPromptArgs
    ): Promise<AiVaultFirstUserPromptResult> => {
      const raw = await transport.call<Record<string, unknown>>('aiVault.getFirstUserPrompt', {
        agent: args.agent,
        filePath: args.filePath,
        ...(args.sessionId ? { sessionId: args.sessionId } : {})
      })
      return {
        prompt: typeof raw?.prompt === 'string' ? raw.prompt : null
      }
    },

    deleteSession: async (
      args: AiVaultDeleteSessionArgs
    ): Promise<AiVaultDeleteSessionResult> => {
      try {
        const raw = await transport.call<Record<string, unknown>>('aiVault.deleteSession', {
          agent: args.agent,
          filePath: args.filePath,
          ...(args.sessionId ? { sessionId: args.sessionId } : {})
        })
        if (raw?.outcome === 'deleted' || raw?.ok === true) {
          return { outcome: 'deleted' }
        }
        return {
          outcome: 'failed',
          agent: args.agent,
          error: asString(raw?.error) ?? 'Failed to delete session'
        }
      } catch (error) {
        return mapDeleteErrorToResult(error, args.agent)
      }
    },

    onWindowFocused: (callback: () => void): (() => void) => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
        return () => {}
      }
      const handler = (): void => {
        callback()
      }
      window.addEventListener('focus', handler)
      return () => {
        window.removeEventListener('focus', handler)
      }
    },

    getScanProgress: async (scanKey: string): Promise<AiVaultScanProgress | null> => {
      const cached = scanProgressByKey.get(scanKey)
      if (cached) return cached
      const raw = await transport
        .call<Record<string, unknown>>('aiVault.getScanProgress', { scanKey })
        .catch(() => null)
      return mapRawScanProgress(raw)
    },

    onScanProgress: (callback: (update: AiVaultScanProgressUpdate) => void): (() => void) => {
      scanProgressListeners.add(callback)
      return () => {
        scanProgressListeners.delete(callback)
      }
    }
  } satisfies PreloadApi['aiVault']
}
