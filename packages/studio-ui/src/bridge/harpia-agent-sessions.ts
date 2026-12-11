import type { HarpiaTransport } from '@harpia/protocol'
import type { RuntimeRpcResponse } from './harpia-runtime-rpc-extended'

interface JournalItem {
  itemId: string
  sequence: number
  revision: number
  observedAt: number
  turnScope?: { kind: 'turn'; turnItemId: string }
  body: Record<string, unknown>
}

interface TrackedWorkflow {
  callId: string
  kind?: 'workflow' | 'agent' | 'monitor'
  description: string
  state: 'running' | 'completed' | 'failed'
  startedAt: number
  settledAt?: number
}

interface ManagedSession {
  sessionId: string
  backendSessionId: string
  providerConversationId?: string
  workspaceId: string
  harpiaWorkspaceId: string
  agent: string
  model: string
  effort: string
  permissionMode: string
  options: Record<string, string>
  messagesHydrated: boolean
  epoch: string
  fence: number
  sequence: number
  status: 'idle' | 'working' | 'attention' | null
  hostExecutionPhase: 'starting' | 'ready'
  turnPhase: 'spawning' | 'working' | null
  latestPrompt: string
  lastAssistantMessage: string
  conversationName: string
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  items: JournalItem[]
  itemIndexById: Map<string, number>
  submissions: Array<Record<string, unknown>>
  activeAssistantItemId: string | null
  activeTurnItemId: string | null
  activeAssistantText: string
  toolItemIds: Map<string, string>
  workflows: Map<string, TrackedWorkflow>
  lastStatusPublishedAt: number
  pendingStatusTimer: ReturnType<typeof setTimeout> | null
  quietTurnTimer: ReturnType<typeof setTimeout> | null
  compactedTurnIds: Set<string>
  pendingAutoCompact: { usagePercent: number; thresholdPercent: number } | null
  lastContextUsage?: {
    usedTokens: number
    windowTokens: number
    percentage: number
    capturedAt: number
  }
}

interface AutoCompactConfig {
  enabled: boolean
  defaultPercent: number
  perAgentPercent: Record<string, number>
}

const DEFAULT_AUTO_COMPACT_PERCENT = 80
const QUIET_TURN_CHECK_MS = 45_000

type FrameListener = (event: Record<string, unknown>) => void

function extractTextFromBody(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (!raw || typeof raw !== 'object') return ''
  const rec = raw as Record<string, unknown>
  if (typeof rec.text === 'string') return rec.text
  if (Array.isArray(rec.blocks)) {
    return rec.blocks
      .map((b) =>
        b && typeof b === 'object' && typeof (b as Record<string, unknown>).text === 'string'
          ? String((b as Record<string, unknown>).text)
          : ''
      )
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function makeOk<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: `harpia-as-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ok: true,
    result,
    _meta: { runtimeId: 'harpia-local-runtime' }
  } as RuntimeRpcResponse<T>
}

export class HarpiaAgentSessionManager {
  private readonly transport: HarpiaTransport
  private readonly sessions = new Map<string, ManagedSession>()
  private readonly backendToSessionId = new Map<string, string>()
  private readonly sessionListeners = new Map<string, Set<FrameListener>>()
  private readonly statusListeners = new Set<FrameListener>()
  private transportUnsubscribe: (() => void) | null = null
  private disposed = false
  private installedAgentsCache: { expiresAt: number; ids: string[] } | null = null
  private installedAgentsInFlight: Promise<string[]> | null = null
  private installedAgentsGen = 0
  private catalogAgentsCache: { expiresAt: number; ids: string[] } | null = null
  private catalogAgentsInFlight: Promise<string[]> | null = null
  private hydratedFromBackend = false
  private hydrateSessionsInFlight: Promise<void> | null = null
  private readonly hydrateMessagesInFlight = new Map<string, Promise<void>>()
  private autoCompactConfigCache: { expiresAt: number; config: AutoCompactConfig } | null = null
  private autoCompactConfigInFlight: Promise<AutoCompactConfig> | null = null

  constructor(transport: HarpiaTransport) {
    this.transport = transport
  }

  invalidateCatalogCache(): void {
    this.installedAgentsGen += 1
    this.installedAgentsCache = null
    this.installedAgentsInFlight = null
    this.catalogAgentsCache = null
    this.catalogAgentsInFlight = null
    this.autoCompactConfigCache = null
    this.autoCompactConfigInFlight = null
  }

  dispose(): void {
    this.disposed = true
    this.invalidateCatalogCache()
    this.hydratedFromBackend = false
    this.hydrateSessionsInFlight = null
    this.hydrateMessagesInFlight.clear()
    this.transportUnsubscribe?.()
    this.transportUnsubscribe = null
    for (const s of this.sessions.values()) {
      if (s.pendingStatusTimer !== null) {
        clearTimeout(s.pendingStatusTimer)
        s.pendingStatusTimer = null
      }
      if (s.quietTurnTimer !== null) {
        clearTimeout(s.quietTurnTimer)
        s.quietTurnTimer = null
      }
    }
    this.sessions.clear()
    this.backendToSessionId.clear()
    this.sessionListeners.clear()
    this.statusListeners.clear()
  }

  async hydrateSessions(
    resolveWorkspaceDisplayId?: (harpiaWsId: string) => string
  ): Promise<void> {
    if (this.disposed || this.hydratedFromBackend) return
    if (this.hydrateSessionsInFlight) {
      return this.hydrateSessionsInFlight
    }
    const req = (async () => {
      try {
        const raw = (await this.transport.call('chat.list', {
          workspaceId: null,
          includeArchived: false
        })) as
          | { sessions?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
          | null
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.sessions) ? raw.sessions : []
        for (const rec of list) {
          if (!rec || typeof rec !== 'object') continue
          const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : ''
          if (!id) continue
          if (this.sessions.has(id) || this.backendToSessionId.has(id)) continue
          const harpiaWorkspaceId = typeof rec.workspaceId === 'string' ? rec.workspaceId : ''
          const workspaceId = resolveWorkspaceDisplayId?.(harpiaWorkspaceId) || harpiaWorkspaceId
          const agent = typeof rec.agentId === 'string' && rec.agentId ? rec.agentId : 'claude'
          const defaultModel = String(this.getModelCatalog(agent).defaultModel ?? 'claude-sonnet-4-5')
          const rawStatus = String(rec.status ?? 'idle')
          const status: 'idle' | 'working' | 'attention' =
            rawStatus === 'streaming'
              ? 'working'
              : rawStatus === 'waiting-approval'
                ? 'attention'
                : 'idle'
          const createdAt = Number(rec.createdAtMs ?? rec.createdAt ?? Date.now())
          const updatedAt = Number(rec.updatedAtMs ?? rec.updatedAt ?? createdAt)
          const session: ManagedSession = {
            sessionId: id,
            backendSessionId: id,
            workspaceId,
            harpiaWorkspaceId,
            agent,
            model: typeof rec.model === 'string' && rec.model ? rec.model : defaultModel,
            effort: typeof rec.effort === 'string' && rec.effort ? rec.effort : 'medium',
            permissionMode:
              typeof rec.permissionMode === 'string' && rec.permissionMode
                ? rec.permissionMode
                : 'default',
            options: {},
            messagesHydrated: false,
            epoch: `epoch-${createdAt}`,
            fence: Math.max(1, Number(rec.runtimeFence ?? 1)),
            sequence: 0,
            status,
            hostExecutionPhase: 'ready',
            turnPhase: status === 'working' ? 'working' : null,
            latestPrompt: '',
            lastAssistantMessage: '',
            conversationName:
              typeof rec.title === 'string' && rec.title.trim()
                ? rec.title.trim()
                : `${agent[0]?.toUpperCase() ?? 'A'}${agent.slice(1)} Chat`,
            createdAt,
            updatedAt,
            lastActivityAt: updatedAt,
            items: [],
            itemIndexById: new Map(),
            submissions: [],
            activeAssistantItemId: null,
            activeTurnItemId: null,
            activeAssistantText: '',
            toolItemIds: new Map(),
            workflows: new Map(),
            lastStatusPublishedAt: 0,
            pendingStatusTimer: null,
            quietTurnTimer: null,
            compactedTurnIds: new Set(),
            pendingAutoCompact: null
          }
          this.sessions.set(id, session)
          this.backendToSessionId.set(id, id)
        }
        this.hydratedFromBackend = true
      } catch {
        // Keep in-memory state if backend chat.list is unavailable.
      }
    })().finally(() => {
      if (this.hydrateSessionsInFlight === req) {
        this.hydrateSessionsInFlight = null
      }
    })
    this.hydrateSessionsInFlight = req
    return req
  }

  async hydrateSessionMessages(sessionId: string): Promise<void> {
    if (this.disposed || !sessionId) return
    if (!this.hydratedFromBackend) {
      await this.hydrateSessions()
    }
    const existing = this.sessions.get(sessionId)
    if (existing?.messagesHydrated) return
    const inFlight = this.hydrateMessagesInFlight.get(sessionId)
    if (inFlight) return inFlight

    const req = (async () => {
      try {
        const backendId = existing?.backendSessionId ?? sessionId
        const raw = (await this.transport.call('chat.messages', {
          sessionId: backendId
        })) as
          | { messages?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
          | null
        const records = Array.isArray(raw)
          ? raw
          : Array.isArray(raw?.messages)
            ? raw.messages
            : []
        let target = this.sessions.get(sessionId)
        if (!target && records.length > 0) {
          const now = Date.now()
          const defaultModel = String(
            this.getModelCatalog('claude').defaultModel ?? 'claude-sonnet-4-5'
          )
          target = {
            sessionId,
            backendSessionId: backendId,
            workspaceId: '',
            harpiaWorkspaceId: '',
            agent: 'claude',
            model: defaultModel,
            effort: 'medium',
            permissionMode: 'default',
            options: {},
            messagesHydrated: false,
            epoch: `epoch-${now}`,
            fence: 1,
            sequence: 0,
            status: 'idle',
            hostExecutionPhase: 'ready',
            turnPhase: null,
            latestPrompt: '',
            lastAssistantMessage: '',
            conversationName: 'Claude Chat',
            createdAt: now,
            updatedAt: now,
            lastActivityAt: now,
            items: [],
            itemIndexById: new Map(),
            submissions: [],
            activeAssistantItemId: null,
            activeTurnItemId: null,
            activeAssistantText: '',
            toolItemIds: new Map(),
            workflows: new Map(),
            lastStatusPublishedAt: 0,
            pendingStatusTimer: null,
            quietTurnTimer: null,
            compactedTurnIds: new Set(),
            pendingAutoCompact: null
          }
          this.sessions.set(sessionId, target)
          this.backendToSessionId.set(backendId, sessionId)
        }
        if (!target) return

        const sorted = [...records].sort(
          (a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0)
        )
        for (const msg of sorted) {
          if (!msg || typeof msg !== 'object') continue
          const msgId =
            typeof msg.id === 'string' && msg.id.trim()
              ? `msg-${msg.id.trim()}`
              : `msg-hydrated-${target.sequence + 1}`
          if (target.itemIndexById.has(msgId)) continue
          const rawRole = String(msg.role ?? 'assistant').toLowerCase()
          const role =
            rawRole === 'user' || rawRole === 'assistant' || rawRole === 'system' || rawRole === 'tool'
              ? rawRole
              : 'assistant'
          const content = typeof msg.content === 'string' ? msg.content : ''
          const observedAt = Number(msg.createdAtMs ?? msg.timestamp ?? target.updatedAt)
          target.sequence += 1
          const item: JournalItem = {
            itemId: msgId,
            sequence: target.sequence,
            revision: 1,
            observedAt,
            body: {
              kind: 'message',
              role,
              state: 'completed',
              completedAt: observedAt,
              blocks: [{ type: 'text', text: content }]
            }
          }
          this.pushJournalItem(target, item)
          if (role === 'user' && content) {
            target.latestPrompt = content
          } else if (role === 'assistant' && content) {
            target.lastAssistantMessage = content.slice(0, 240)
          }
          if (observedAt > target.updatedAt) {
            target.updatedAt = observedAt
          }
        }
        target.messagesHydrated = true
      } catch {
        // Keep in-memory state if chat.messages is unavailable.
      }
    })().finally(() => {
      if (this.hydrateMessagesInFlight.get(sessionId) === req) {
        this.hydrateMessagesInFlight.delete(sessionId)
      }
    })
    this.hydrateMessagesInFlight.set(sessionId, req)
    return req
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  listLiveSessions(): Array<{
    sessionId: string
    workspaceId: string
    agent: string
    conversationName: string
    status: 'idle' | 'working' | 'attention' | null
    updatedAt: number
  }> {
    return Array.from(this.sessions.values())
      .map((s) => ({
        sessionId: s.sessionId,
        workspaceId: s.workspaceId,
        agent: s.agent,
        conversationName: s.conversationName || `${s.agent} session`,
        status: s.status,
        updatedAt: s.updatedAt
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private ensureTransportSubscription(): void {
    if (this.transportUnsubscribe || !this.transport.subscribe) return
    this.transportUnsubscribe = this.transport.subscribe('*', (ev) => {
      const rec = ev as unknown as Record<string, unknown>
      const topic = String(rec.topic ?? rec.type ?? '')
      if (topic !== 'chat.delta' && topic !== 'chat.status') return
      const payload = (rec.payload ?? rec) as Record<string, unknown>
      const rawSessionId = String(payload.sessionId ?? '')
      const mappedId = this.backendToSessionId.get(rawSessionId) ?? rawSessionId
      const session = this.sessions.get(mappedId)
      if (!session) return

      if (topic === 'chat.delta') {
        const inner = (payload.event ?? payload) as Record<string, unknown>
        const kind = String(inner.kind ?? 'text')
        const text = typeof inner.text === 'string' ? inner.text : ''
        const data =
          inner.data && typeof inner.data === 'object'
            ? (inner.data as Record<string, unknown>)
            : null

        if (kind === 'starting' || kind === 'spawning') {
          session.hostExecutionPhase = 'starting'
          session.turnPhase = 'spawning'
          session.status = 'working'
          session.updatedAt = Date.now()
          this.publishStatusSummary(session, true)
          return
        }

        const hasMeaningfulPayload =
          text.length > 0 ||
          (data !== null && Object.keys(data).length > 0) ||
          kind !== 'text'
        if (hasMeaningfulPayload && session.hostExecutionPhase === 'starting') {
          session.hostExecutionPhase = 'ready'
          session.turnPhase = 'working'
          this.publishStatusSummary(session, true)
        }
        if (hasMeaningfulPayload) {
          session.lastActivityAt = Date.now()
          this.armQuietTurnMonitor(session)
        }

        if (
          kind === 'usage' ||
          kind === 'context_usage' ||
          kind === 'turn_result' ||
          kind === 'turn_complete' ||
          data?.usage !== undefined ||
          data?.contextUsage !== undefined ||
          payload.usage !== undefined
        ) {
          this.recordUsageTelemetry(session, data, payload)
        }

        if (kind === 'usage' || kind === 'context_usage' || kind === 'heartbeat' || kind === 'keepalive') {
          return
        }

        if (kind === 'session_init' || kind === 'turn_result') {
          const cid = typeof data?.conversationId === 'string' ? data.conversationId.trim() : ''
          if (cid) {
            session.providerConversationId = cid
          }
          const finalText =
            (typeof data?.finalText === 'string' && data.finalText) || text || ''
          if (kind === 'turn_result' && finalText) {
            this.reconcileFinalAssistantText(session, finalText)
          }
          return
        }

        if (kind === 'text_final') {
          if (text) {
            this.reconcileFinalAssistantText(session, text)
          }
          return
        }

        if (kind === 'step_ignored') {
          return
        }

        if (
          kind === 'workflow_start' ||
          kind === 'workflow_update' ||
          kind === 'workflow_done' ||
          kind === 'workflow_error'
        ) {
          if (data) {
            this.upsertWorkflowItem(session, kind, data)
          }
          return
        }

        if (kind === 'tool_calls_batch') {
          if (text) {
            this.appendAssistantDelta(session, text, false)
          }
          if (Array.isArray(data?.toolCalls)) {
            this.upsertToolCallsBatch(
              session,
              data.toolCalls as Array<Record<string, unknown>>
            )
          }
          return
        }

        if (kind === 'tool_results_batch') {
          if (Array.isArray(data?.results)) {
            this.applyToolResultsBatch(
              session,
              data.results as Array<Record<string, unknown>>
            )
          }
          return
        }

        if (
          kind === 'tool_call_start' ||
          kind === 'tool_call_done' ||
          kind === 'tool_call_error'
        ) {
          if (data) {
            this.upsertToolCallItem(session, kind, data)
          }
          return
        }

        if (kind === 'turn_complete' || kind === 'turn_error') {
          if (kind === 'turn_error' && (text || !session.activeAssistantItemId)) {
            const msg = text || `${session.agent} exited with an error.`
            this.appendAssistantDelta(session, msg, false)
          }
          this.finishTurn(session, kind === 'turn_complete' ? 'completed' : 'failed')
          return
        }

        if (text) {
          this.appendAssistantDelta(session, text, kind === 'thinking')
        }
        if (Array.isArray(data?.toolCalls) && data.toolCalls.length > 0) {
          this.upsertToolCallsBatch(
            session,
            data.toolCalls as Array<Record<string, unknown>>
          )
        }
      } else if (topic === 'chat.status') {
        const st = String(payload.status ?? '').toLowerCase()
        if (st === 'starting' || st === 'spawning') {
          session.hostExecutionPhase = 'starting'
          session.turnPhase = 'spawning'
          session.status = 'working'
          session.updatedAt = Date.now()
          this.publishStatusSummary(session, true)
        } else if (st === 'streaming' || st === 'working' || st === 'running') {
          session.hostExecutionPhase = 'ready'
          session.turnPhase = 'working'
          session.status = 'working'
          session.lastActivityAt = Date.now()
          this.armQuietTurnMonitor(session)
          this.publishStatusSummary(session, true)
        } else if (st === 'idle' || st === 'cancelled' || st === 'completed') {
          this.finishTurn(session, st === 'cancelled' ? 'interrupted' : 'completed')
        }
      }
    })
  }

  private publishSessionFrame(sessionId: string, frame: Record<string, unknown>): void {
    const listeners = this.sessionListeners.get(sessionId)
    if (!listeners) return
    for (const fn of listeners) {
      fn(frame)
    }
  }

  private publishStatusSummary(session: ManagedSession, immediate = true): void {
    if (this.disposed || this.statusListeners.size === 0) {
      if (session.pendingStatusTimer !== null) {
        clearTimeout(session.pendingStatusTimer)
        session.pendingStatusTimer = null
      }
      return
    }
    const STATUS_THROTTLE_MS = 250
    const now = Date.now()
    if (!immediate && now - session.lastStatusPublishedAt < STATUS_THROTTLE_MS) {
      if (session.pendingStatusTimer === null) {
        const waitMs = Math.max(16, STATUS_THROTTLE_MS - (now - session.lastStatusPublishedAt))
        session.pendingStatusTimer = setTimeout(() => {
          session.pendingStatusTimer = null
          this.publishStatusSummary(session, true)
        }, waitMs)
      }
      return
    }
    if (session.pendingStatusTimer !== null) {
      clearTimeout(session.pendingStatusTimer)
      session.pendingStatusTimer = null
    }
    session.lastStatusPublishedAt = now
    const summary = this.buildStatusSummary(session)
    for (const fn of this.statusListeners) {
      fn({ type: 'status', session: summary })
    }
  }

  private buildBackgroundTaskState(session: ManagedSession): Record<string, unknown> | undefined {
    const runningWorkflows = [...session.workflows.values()].filter((w) => w.state === 'running')
    const settledWorkflows = [...session.workflows.values()].filter((w) => w.state !== 'running')
    if (runningWorkflows.length === 0 && settledWorkflows.length === 0) {
      return undefined
    }
    return {
      state: 'monitoring',
      tasks: runningWorkflows.map((w) => ({
        id: w.callId,
        kind: w.kind ?? 'workflow',
        description: w.description,
        state: 'working',
        startedAt: w.startedAt,
        stoppable: false
      })),
      settledTasks: settledWorkflows.map((w) => ({
        id: w.callId,
        kind: w.kind ?? 'workflow',
        description: w.description,
        state: w.state === 'failed' ? 'blocked' : 'done',
        startedAt: w.startedAt,
        stoppable: false
      })),
      supportsTaskStop: false,
      supportsStopAll: false
    }
  }

  private buildStatusSummary(session: ManagedSession): Record<string, unknown> {
    const runningTasks = [...session.workflows.values()]
      .filter((w) => w.state === 'running')
      .map((w) => ({
        id: w.callId,
        kind: w.kind ?? 'workflow',
        description: w.description,
        state: 'working',
        startedAt: w.startedAt,
        stoppable: false
      }))
    return {
      sessionId: session.sessionId,
      workspaceId: session.workspaceId,
      agent: session.agent,
      status: session.status,
      hostExecutionOwned: true,
      hostExecutionPhase: session.hostExecutionPhase,
      ...(session.turnPhase ? { turnPhase: session.turnPhase } : {}),
      latestPrompt: session.latestPrompt,
      model: session.model,
      effort: session.effort,
      permissionMode: session.permissionMode,
      lastAssistantMessage: session.lastAssistantMessage || undefined,
      conversationName: session.conversationName,
      updatedAt: session.updatedAt,
      ...(session.lastContextUsage ? { contextUsage: session.lastContextUsage } : {}),
      ...(runningTasks.length > 0 ? { backgroundTasks: runningTasks } : {})
    }
  }

  private buildHistoryPage(session: ManagedSession): Record<string, unknown> {
    const firstItem = session.items[0]
    const lastItem = session.items[session.items.length - 1]
    const oldest = firstItem
      ? { epoch: session.epoch, sequence: firstItem.sequence }
      : null
    const newest = lastItem
      ? { epoch: session.epoch, sequence: lastItem.sequence }
      : null
    const nextCursor = { epoch: session.epoch, sequence: session.sequence }
    return {
      sessionId: session.sessionId,
      epoch: session.epoch,
      fence: session.fence,
      direction: 'tail',
      items: [...session.items],
      removedItemIds: [],
      submissions: session.submissions,
      window: { oldest, newest, nextCursor },
      liveCursor: nextCursor,
      hasOlder: false,
      hasNewer: false,
      hostNow: Date.now()
    }
  }

  private makeBoundedOutput(raw: string): Record<string, unknown> {
    const MAX_HEAD = 32_768
    const truncated = raw.length > MAX_HEAD
    return {
      head: truncated ? raw.slice(0, MAX_HEAD) : raw,
      byteLength: raw.length,
      digest: `len-${raw.length}`,
      truncated
    }
  }

  /** Appends a new journal item and indexes it in O(1). */
  private pushJournalItem(session: ManagedSession, item: JournalItem): void {
    session.itemIndexById.set(item.itemId, session.items.length)
    session.items.push(item)
  }

  /** Replaces an existing journal item in O(1) with a new immutable object reference so WeakMap-keyed UI projectors recompute. */
  private replaceJournalItem(
    session: ManagedSession,
    itemId: string,
    mutateBody: (prevBody: Record<string, unknown>) => Record<string, unknown>
  ): JournalItem | null {
    let idx = session.itemIndexById.get(itemId)
    if (idx === undefined || session.items[idx]?.itemId !== itemId) {
      idx = session.items.findIndex((i) => i.itemId === itemId)
      if (idx === -1) return null
      session.itemIndexById.set(itemId, idx)
    }
    const existing = session.items[idx]
    if (!existing) return null
    const next: JournalItem = {
      ...existing,
      revision: existing.revision + 1,
      body: mutateBody(existing.body)
    }
    session.items[idx] = next
    return next
  }

  private closeActiveAssistantMessage(session: ManagedSession, now: number): JournalItem | null {
    if (!session.activeAssistantItemId) return null
    const targetId = session.activeAssistantItemId
    session.activeAssistantItemId = null
    session.activeAssistantText = ''
    return this.replaceJournalItem(session, targetId, (prevBody) => ({
      ...prevBody,
      state: 'completed',
      completedAt: now
    }))
  }

  /** Bounds settled background-task entries and tool-call lookup maps so long sessions keep flat memory. */
  private pruneSessionCaches(session: ManagedSession): void {
    const MAX_SETTLED_WORKFLOWS = 50
    const MAX_TOOL_ITEM_IDS = 500
    let settledCount = 0
    for (const wf of session.workflows.values()) {
      if (wf.state !== 'running') settledCount += 1
    }
    if (settledCount > MAX_SETTLED_WORKFLOWS) {
      let toDrop = settledCount - MAX_SETTLED_WORKFLOWS
      for (const [key, wf] of session.workflows.entries()) {
        if (toDrop <= 0) break
        if (wf.state !== 'running') {
          session.workflows.delete(key)
          toDrop -= 1
        }
      }
    }
    if (session.toolItemIds.size > MAX_TOOL_ITEM_IDS) {
      let toDrop = session.toolItemIds.size - MAX_TOOL_ITEM_IDS
      for (const [key, itemId] of session.toolItemIds.entries()) {
        if (toDrop <= 0) break
        if (session.workflows.get(key)?.state === 'running') continue
        const idx = session.itemIndexById.get(itemId)
        if (idx !== undefined && session.items[idx]?.body.state === 'running') continue
        session.toolItemIds.delete(key)
        toDrop -= 1
      }
    }
  }

  /** Coalesces multiple parallel tool_use calls from a single provider message into ONE batch frame (1 React render). */
  private upsertToolCallsBatch(
    session: ManagedSession,
    calls: Array<Record<string, unknown>>
  ): void {
    if (calls.length === 0) return
    const now = Date.now()
    session.updatedAt = now
    const batch: JournalItem[] = []
    const closedAsst = this.closeActiveAssistantMessage(session, now)
    if (closedAsst) batch.push(closedAsst)

    for (const data of calls) {
      const callId = String(data.callId ?? `tool-${session.sequence + 1}`)
      const name = String(data.name ?? 'tool')
      const input = data.input ?? {}
      const existingId = session.toolItemIds.get(callId)
      const replaced = existingId
        ? this.replaceJournalItem(session, existingId, (prevBody) => ({
            ...prevBody,
            name,
            input,
            callId,
            state: 'running'
          }))
        : null
      if (replaced) {
        batch.push(replaced)
      } else {
        session.sequence += 1
        const itemId = `tool-${callId}-${session.sequence}`
        session.toolItemIds.set(callId, itemId)
        const item: JournalItem = {
          itemId,
          sequence: session.sequence,
          revision: 1,
          observedAt: now,
          ...(session.activeTurnItemId
            ? { turnScope: { kind: 'turn', turnItemId: session.activeTurnItemId } }
            : {}),
          body: {
            kind: 'tool-call',
            name,
            input,
            callId,
            state: 'running'
          }
        }
        this.pushJournalItem(session, item)
        batch.push(item)
      }
    }
    if (batch.length > 0) {
      this.emitBatch(session, batch)
      this.publishStatusSummary(session, false)
    }
    this.pruneSessionCaches(session)
  }

  /** Coalesces multiple tool_result blocks from a single provider message into ONE batch frame. */
  private applyToolResultsBatch(
    session: ManagedSession,
    results: Array<Record<string, unknown>>
  ): void {
    if (results.length === 0) return
    const now = Date.now()
    session.updatedAt = now
    const batch: JournalItem[] = []

    for (const data of results) {
      const callId = String(data.callId ?? '')
      if (!callId) continue
      const isError = data.isError === true
      const state = isError ? 'failed' : 'completed'
      const outputStr = typeof data.output === 'string' && data.output.length > 0 ? data.output : null
      const existingId = session.toolItemIds.get(callId)
      const replaced = existingId
        ? this.replaceJournalItem(session, existingId, (prevBody) => ({
            ...prevBody,
            state,
            ...(outputStr ? { output: this.makeBoundedOutput(outputStr) } : {})
          }))
        : null
      if (replaced) {
        batch.push(replaced)
      }
    }
    if (batch.length > 0) {
      this.emitBatch(session, batch)
      this.publishStatusSummary(session, false)
    }
    this.pruneSessionCaches(session)
  }

  private upsertToolCallItem(
    session: ManagedSession,
    kind: 'tool_call_start' | 'tool_call_done' | 'tool_call_error',
    data: Record<string, unknown>
  ): void {
    const now = Date.now()
    session.updatedAt = now
    const callId = String(data.callId ?? `tool-${session.sequence + 1}`)
    const name = String(data.name ?? 'tool')
    const input = data.input ?? {}
    const state =
      kind === 'tool_call_start'
        ? 'running'
        : kind === 'tool_call_error' || data.isError === true
          ? 'failed'
          : 'completed'
    const outputStr = typeof data.output === 'string' && data.output.length > 0 ? data.output : null

    const batch: JournalItem[] = []
    const closedAsst = this.closeActiveAssistantMessage(session, now)
    if (closedAsst) batch.push(closedAsst)

    const existingId = session.toolItemIds.get(callId)
    const hasExplicitName = typeof data.name === 'string' && data.name.trim() !== '' && data.name !== 'tool'
    const hasExplicitInput = data.input !== undefined && data.input !== null
    const replaced = existingId
      ? this.replaceJournalItem(session, existingId, (prevBody) => ({
          ...prevBody,
          name: hasExplicitName ? name : String(prevBody.name ?? name),
          input: hasExplicitInput ? input : (prevBody.input ?? {}),
          callId,
          state,
          ...(outputStr ? { output: this.makeBoundedOutput(outputStr) } : {})
        }))
      : null
    const effectiveName = String((replaced?.body.name ?? name) || 'tool').toLowerCase()
    const effectiveInput =
      (replaced?.body.input && typeof replaced.body.input === 'object'
        ? (replaced.body.input as Record<string, unknown>)
        : input && typeof input === 'object'
          ? (input as Record<string, unknown>)
          : {})
    const isBgTool =
      effectiveName === 'invoke_subagent' ||
      effectiveName === 'browser_subagent' ||
      effectiveName === 'codebase_investigator' ||
      effectiveName === 'schedule'
    if (isBgTool) {
      const bgKind: 'agent' | 'monitor' = effectiveName === 'schedule' ? 'monitor' : 'agent'
      const label =
        effectiveName === 'schedule'
          ? String(
              effectiveInput.CronExpression
                ? `Cron: ${effectiveInput.CronExpression}`
                : effectiveInput.DurationSeconds
                  ? `Timer: ${effectiveInput.DurationSeconds}s`
                  : 'Scheduled task'
            )
          : String(
              effectiveInput.Role ??
                effectiveInput.TypeName ??
                effectiveInput.objective ??
                effectiveName
            )
      const prevBg = session.workflows.get(callId)
      session.workflows.set(callId, {
        callId,
        kind: bgKind,
        description: label,
        state,
        startedAt: prevBg?.startedAt ?? now,
        settledAt: state === 'running' ? undefined : (prevBg?.settledAt ?? now)
      })
    }
    if (replaced) {
      batch.push(replaced)
    } else {
      session.sequence += 1
      const itemId = `tool-${callId}-${session.sequence}`
      session.toolItemIds.set(callId, itemId)
      const item: JournalItem = {
        itemId,
        sequence: session.sequence,
        revision: 1,
        observedAt: now,
        ...(session.activeTurnItemId
          ? { turnScope: { kind: 'turn', turnItemId: session.activeTurnItemId } }
          : {}),
        body: {
          kind: 'tool-call',
          name,
          input,
          callId,
          state,
          ...(outputStr ? { output: this.makeBoundedOutput(outputStr) } : {})
        }
      }
      this.pushJournalItem(session, item)
      batch.push(item)
    }
    if (kind !== 'tool_call_start') {
      this.pruneSessionCaches(session)
    }
    this.emitBatch(session, batch, [], isBgTool)
    this.publishStatusSummary(session, kind !== 'tool_call_start')
  }

  private upsertWorkflowItem(
    session: ManagedSession,
    kind: 'workflow_start' | 'workflow_update' | 'workflow_done' | 'workflow_error',
    data: Record<string, unknown>
  ): void {
    const now = Date.now()
    session.updatedAt = now
    const callId = String(data.callId ?? `wf-${session.sequence + 1}`)
    const description = String(data.description ?? 'Workflow')
    const wfState: 'running' | 'completed' | 'failed' =
      kind === 'workflow_error'
        ? 'failed'
        : kind === 'workflow_done'
          ? 'completed'
          : 'running'
    const prevTracked = session.workflows.get(callId)
    const existingId = session.toolItemIds.get(callId)
    const existingIdx = existingId ? session.itemIndexById.get(existingId) : undefined
    const existingItem = existingIdx !== undefined ? session.items[existingIdx] : undefined
    // Ignore stale or duplicate events once a workflow has already reached a terminal state.
    if (prevTracked && prevTracked.state !== 'running') {
      return
    }
    if (
      !prevTracked &&
      existingItem &&
      (existingItem.body.state === 'completed' || existingItem.body.state === 'failed')
    ) {
      return
    }
    const prevInput =
      existingItem?.body.input && typeof existingItem.body.input === 'object'
        ? (existingItem.body.input as Record<string, unknown>)
        : null
    const prevSnap =
      prevInput?.__harpiaWorkflow && typeof prevInput.__harpiaWorkflow === 'object'
        ? (prevInput.__harpiaWorkflow as Record<string, unknown>)
        : null

    const startedAt = prevTracked?.startedAt ?? now
    const settledAt = wfState === 'running' ? undefined : (prevTracked?.settledAt ?? now)
    session.workflows.set(callId, {
      callId,
      description,
      state: wfState,
      startedAt,
      settledAt
    })

    const nextPhases =
      Array.isArray(data.phases) && data.phases.length > 0
        ? data.phases
        : Array.isArray(prevSnap?.phases)
          ? prevSnap.phases
          : []
    const nextAgents =
      Array.isArray(data.agents) && data.agents.length > 0
        ? data.agents
        : Array.isArray(prevSnap?.agents)
          ? prevSnap.agents
          : []
    const nextLogs =
      Array.isArray(data.logs) && data.logs.length > 0
        ? data.logs.slice(-200)
        : Array.isArray(prevSnap?.logs)
          ? (prevSnap.logs as unknown[]).slice(-200)
          : []

    const workflowSnapshot = {
      callId,
      conversationId: typeof data.conversationId === 'string' ? data.conversationId : '',
      stepIndex: typeof data.stepIndex === 'number' ? data.stepIndex : 0,
      description,
      state: wfState,
      startedAt,
      ...(settledAt !== undefined ? { settledAt } : {}),
      ...(typeof data.durationSeconds === 'number' ? { durationSeconds: data.durationSeconds } : {}),
      ...(typeof data.currentPhase === 'string'
        ? { currentPhase: data.currentPhase }
        : typeof prevSnap?.currentPhase === 'string'
          ? { currentPhase: prevSnap.currentPhase }
          : {}),
      phases: nextPhases,
      agents: nextAgents,
      logs: nextLogs,
      ...(typeof data.output === 'string' ? { output: data.output } : {}),
      ...(typeof data.logPath === 'string'
        ? { logPath: data.logPath }
        : typeof prevSnap?.logPath === 'string'
          ? { logPath: prevSnap.logPath }
          : {})
    }

    const rawOutput =
      typeof data.rawOutput === 'string' && data.rawOutput.length > 0
        ? data.rawOutput
        : typeof data.output === 'string' && data.output.length > 0
          ? data.output
          : null

    const batch: JournalItem[] = []
    const closedAsst = this.closeActiveAssistantMessage(session, now)
    if (closedAsst) batch.push(closedAsst)

    const toolInput = {
      Description: description,
      __harpiaWorkflow: workflowSnapshot
    }

    const replaced = existingId
      ? this.replaceJournalItem(session, existingId, (prevBody) => ({
          ...prevBody,
          kind: 'tool-call',
          name: 'run_workflow',
          callId,
          state: wfState,
          input: toolInput,
          ...(rawOutput ? { output: this.makeBoundedOutput(rawOutput) } : {})
        }))
      : null
    if (replaced) {
      batch.push(replaced)
    } else {
      session.sequence += 1
      const itemId = `workflow-${callId}-${session.sequence}`
      session.toolItemIds.set(callId, itemId)
      const item: JournalItem = {
        itemId,
        sequence: session.sequence,
        revision: 1,
        observedAt: now,
        ...(session.activeTurnItemId
          ? { turnScope: { kind: 'turn', turnItemId: session.activeTurnItemId } }
          : {}),
        body: {
          kind: 'tool-call',
          name: 'run_workflow',
          callId,
          state: wfState,
          input: toolInput,
          ...(rawOutput ? { output: this.makeBoundedOutput(rawOutput) } : {})
        }
      }
      this.pushJournalItem(session, item)
      batch.push(item)
    }
    if (kind !== 'workflow_update') {
      this.pruneSessionCaches(session)
    }
    this.emitBatch(session, batch, [], true)
    this.publishStatusSummary(session, kind !== 'workflow_update')
  }

  private appendAssistantDelta(session: ManagedSession, chunk: string, isThinking: boolean): void {
    const now = Date.now()
    session.updatedAt = now
    if (!session.activeAssistantItemId) {
      session.sequence += 1
      const itemId = `msg-asst-${session.sequence}`
      session.activeAssistantItemId = itemId
      session.activeAssistantText = isThinking ? '' : chunk
      const item: JournalItem = {
        itemId,
        sequence: session.sequence,
        revision: 1,
        observedAt: now,
        ...(session.activeTurnItemId
          ? { turnScope: { kind: 'turn', turnItemId: session.activeTurnItemId } }
          : {}),
        body: {
          kind: 'message',
          role: 'assistant',
          state: 'running',
          blocks: isThinking
            ? [{ type: 'thinking', text: chunk }]
            : [{ type: 'text', text: chunk }]
        }
      }
      this.pushJournalItem(session, item)
      if (!isThinking) {
        session.lastAssistantMessage = chunk.slice(0, 240)
      }
      this.emitBatch(session, [item])
    } else {
      const targetId = session.activeAssistantItemId
      if (!isThinking) {
        session.activeAssistantText = `${session.activeAssistantText}${chunk}`
      }
      const targetType = isThinking ? 'thinking' : 'text'
      const next = this.replaceJournalItem(session, targetId, (prevBody) => {
        const prevBlocks = Array.isArray(prevBody.blocks)
          ? ([...prevBody.blocks] as Array<Record<string, unknown>>)
          : []
        const lastBlock = prevBlocks[prevBlocks.length - 1]
        if (lastBlock && lastBlock.type === targetType) {
          prevBlocks[prevBlocks.length - 1] = {
            ...lastBlock,
            text: `${String(lastBlock.text ?? '')}${chunk}`
          }
        } else {
          prevBlocks.push({ type: targetType, text: chunk })
        }
        return {
          ...prevBody,
          blocks: prevBlocks
        }
      })
      if (!next) return
      if (!isThinking) {
        session.lastAssistantMessage = session.activeAssistantText.slice(0, 240)
      }
      this.emitBatch(session, [next])
    }
    this.publishStatusSummary(session, false)
  }

  /** Reconciles the active assistant message against the provider's authoritative full text so no trailing tokens are ever cut off. */
  private reconcileFinalAssistantText(session: ManagedSession, finalText: string): void {
    if (!finalText) return
    if (!session.activeAssistantItemId) {
      this.appendAssistantDelta(session, finalText, false)
      return
    }
    const targetId = session.activeAssistantItemId
    const idx = session.itemIndexById.get(targetId)
    const existing =
      idx !== undefined && session.items[idx]?.itemId === targetId
        ? session.items[idx]
        : session.items.find((i) => i.itemId === targetId)
    if (!existing) {
      this.appendAssistantDelta(session, finalText, false)
      return
    }
    const prevBlocks = Array.isArray(existing.body.blocks)
      ? ([...existing.body.blocks] as Array<Record<string, unknown>>)
      : []
    const lastTextIndex = [...prevBlocks].reverse().findIndex((b) => b && b.type === 'text')
    const targetIdx = lastTextIndex === -1 ? -1 : prevBlocks.length - 1 - lastTextIndex
    const currentText = targetIdx >= 0 ? String(prevBlocks[targetIdx]?.text ?? '') : ''
    if (currentText === finalText) {
      return
    }
    if (finalText.length >= currentText.length || finalText.startsWith(currentText)) {
      if (targetIdx >= 0) {
        prevBlocks[targetIdx] = { ...prevBlocks[targetIdx], type: 'text', text: finalText }
      } else {
        prevBlocks.push({ type: 'text', text: finalText })
      }
      session.activeAssistantText = finalText
      session.lastAssistantMessage = finalText.slice(0, 240)
      const next = this.replaceJournalItem(session, targetId, (prevBody) => ({
        ...prevBody,
        blocks: prevBlocks
      }))
      if (next) {
        this.emitBatch(session, [next])
        this.publishStatusSummary(session)
      }
    }
  }

  private hasActiveBackgroundWork(session: ManagedSession): boolean {
    for (const wf of session.workflows.values()) {
      if (wf.state === 'running') {
        return true
      }
    }
    for (const itemId of session.toolItemIds.values()) {
      const idx = session.itemIndexById.get(itemId)
      if (idx !== undefined && session.items[idx]?.body.state === 'running') {
        return true
      }
    }
    return false
  }

  private clearQuietTurnMonitor(session: ManagedSession): void {
    if (session.quietTurnTimer !== null) {
      clearTimeout(session.quietTurnTimer)
      session.quietTurnTimer = null
    }
  }

  private armQuietTurnMonitor(session: ManagedSession): void {
    this.clearQuietTurnMonitor(session)
    if (this.disposed || session.status !== 'working' || !session.activeTurnItemId) {
      return
    }
    const turnId = session.activeTurnItemId
    session.quietTurnTimer = setTimeout(() => {
      session.quietTurnTimer = null
      if (this.disposed || session.status !== 'working' || session.activeTurnItemId !== turnId) {
        return
      }
      if (this.hasActiveBackgroundWork(session)) {
        this.armQuietTurnMonitor(session)
        return
      }
      const idleMs = Date.now() - session.lastActivityAt
      if (idleMs < QUIET_TURN_CHECK_MS) {
        this.armQuietTurnMonitor(session)
        return
      }
      void this.transport
        .call<Array<Record<string, unknown>> | { runs?: Array<Record<string, unknown>> }>(
          'chat.activeRuns',
          {}
        )
        .then((res) => {
          if (
            this.disposed ||
            session.status !== 'working' ||
            session.activeTurnItemId !== turnId ||
            this.hasActiveBackgroundWork(session)
          ) {
            return
          }
          const runs = Array.isArray(res)
            ? res
            : res && typeof res === 'object' && Array.isArray(res.runs)
              ? res.runs
              : null
          if (!runs) {
            this.armQuietTurnMonitor(session)
            return
          }
          const stillActive = runs.some(
            (r) =>
              String(r?.sessionId ?? r?.id ?? '') === session.backendSessionId ||
              String(r?.sessionId ?? r?.id ?? '') === session.sessionId
          )
          if (stillActive) {
            this.armQuietTurnMonitor(session)
          } else {
            this.finishTurn(session, 'completed')
          }
        })
        .catch(() => {
          // Keep current turn intact if activeRuns probe is unavailable.
        })
    }, QUIET_TURN_CHECK_MS)
  }

  private readAutoCompactConfig(): Promise<AutoCompactConfig> {
    const now = Date.now()
    if (this.autoCompactConfigCache && this.autoCompactConfigCache.expiresAt > now) {
      return Promise.resolve(this.autoCompactConfigCache.config)
    }
    if (this.autoCompactConfigInFlight) {
      return this.autoCompactConfigInFlight
    }
    const req = (async (): Promise<AutoCompactConfig> => {
      const fallback: AutoCompactConfig = {
        enabled: false,
        defaultPercent: DEFAULT_AUTO_COMPACT_PERCENT,
        perAgentPercent: {}
      }
      try {
        const res = (await this.transport.call('settings.get', {})) as Record<string, unknown> | null
        const entries =
          res && typeof res.entries === 'object' && res.entries !== null
            ? (res.entries as Record<string, unknown>)
            : res && typeof res.settings === 'object' && res.settings !== null
              ? (res.settings as Record<string, unknown>)
              : res ?? {}
        const nativeAutoCompact =
          entries.nativeChatAutoCompact &&
          typeof entries.nativeChatAutoCompact === 'object' &&
          !Array.isArray(entries.nativeChatAutoCompact)
            ? (entries.nativeChatAutoCompact as Record<string, unknown>)
            : null
        const rawThresholds =
          entries.autoCompactThresholds &&
          typeof entries.autoCompactThresholds === 'object' &&
          !Array.isArray(entries.autoCompactThresholds)
            ? (entries.autoCompactThresholds as Record<string, unknown>)
            : null
        const enabled =
          typeof nativeAutoCompact?.enabled === 'boolean'
            ? nativeAutoCompact.enabled
            : typeof entries.autoCompactEnabled === 'boolean'
              ? entries.autoCompactEnabled
              : typeof rawThresholds?.enabled === 'boolean'
                ? rawThresholds.enabled
                : Boolean(nativeAutoCompact || rawThresholds)
        const defaultRaw =
          typeof nativeAutoCompact?.defaultThresholdPercent === 'number'
            ? nativeAutoCompact.defaultThresholdPercent
            : typeof rawThresholds?.defaultPercent === 'number'
              ? rawThresholds.defaultPercent
              : typeof rawThresholds?.default === 'number'
                ? rawThresholds.default
                : typeof entries.autoCompactThresholdPercent === 'number'
                  ? entries.autoCompactThresholdPercent
                  : DEFAULT_AUTO_COMPACT_PERCENT
        const defaultPercent =
          defaultRaw <= 0 ? 0 : Math.min(99, Math.max(10, Math.round(defaultRaw)))
        const perAgentPercent: Record<string, number> = {}
        const nativePerAgent =
          nativeAutoCompact?.perAgentThresholdPercent &&
          typeof nativeAutoCompact.perAgentThresholdPercent === 'object' &&
          !Array.isArray(nativeAutoCompact.perAgentThresholdPercent)
            ? (nativeAutoCompact.perAgentThresholdPercent as Record<string, unknown>)
            : null
        if (rawThresholds) {
          for (const [key, val] of Object.entries(rawThresholds)) {
            if (key === 'enabled' || key === 'default' || key === 'defaultPercent') continue
            if (typeof val === 'number' && Number.isFinite(val)) {
              perAgentPercent[key.toLowerCase()] =
                val <= 0 ? 0 : Math.min(99, Math.max(10, Math.round(val)))
            }
          }
        }
        if (nativePerAgent) {
          for (const [key, val] of Object.entries(nativePerAgent)) {
            if (typeof val === 'number' && Number.isFinite(val)) {
              perAgentPercent[key.toLowerCase()] =
                val <= 0 ? 0 : Math.min(99, Math.max(10, Math.round(val)))
            }
          }
        }
        const config: AutoCompactConfig = { enabled, defaultPercent, perAgentPercent }
        if (!this.disposed) {
          this.autoCompactConfigCache = { expiresAt: Date.now() + 5_000, config }
        }
        return config
      } catch {
        return fallback
      }
    })().finally(() => {
      if (this.autoCompactConfigInFlight === req) {
        this.autoCompactConfigInFlight = null
      }
    })
    this.autoCompactConfigInFlight = req
    return req
  }

  private recordUsageTelemetry(
    session: ManagedSession,
    data: Record<string, unknown> | null,
    payload: Record<string, unknown>
  ): void {
    const usageSource =
      (data?.contextUsage && typeof data.contextUsage === 'object'
        ? (data.contextUsage as Record<string, unknown>)
        : null) ??
      (data?.usage && typeof data.usage === 'object'
        ? (data.usage as Record<string, unknown>)
        : null) ??
      (payload.usage && typeof payload.usage === 'object'
        ? (payload.usage as Record<string, unknown>)
        : null) ??
      data
    if (!usageSource) return

    const inputTokens = Number(usageSource.inputTokens ?? usageSource.input_tokens ?? 0)
    const cacheCreation = Number(
      usageSource.cacheCreationInputTokens ?? usageSource.cache_creation_input_tokens ?? 0
    )
    const cacheRead = Number(
      usageSource.cacheReadInputTokens ?? usageSource.cache_read_input_tokens ?? 0
    )
    const explicitUsed = Number(usageSource.usedTokens ?? usageSource.used_tokens ?? 0)
    const usedTokens =
      explicitUsed > 0 ? explicitUsed : inputTokens + cacheCreation + cacheRead
    const windowTokens = Number(
      usageSource.windowTokens ??
        usageSource.contextWindow ??
        usageSource.window_tokens ??
        usageSource.maxTokens ??
        200_000
    )
    let percentage = Number(
      usageSource.percentage ?? usageSource.contextPercent ?? usageSource.usagePercent ?? Number.NaN
    )
    if (!Number.isFinite(percentage) && usedTokens > 0 && windowTokens > 0) {
      percentage = (usedTokens / windowTokens) * 100
    }
    if (!Number.isFinite(percentage) || percentage <= 0) return

    const capturedAt = Date.now()
    session.lastContextUsage = {
      usedTokens: Math.max(0, Math.round(usedTokens)),
      windowTokens: Math.max(1, Math.round(windowTokens)),
      percentage,
      capturedAt
    }

    if (session.activeTurnItemId) {
      const updatedTurn = this.replaceJournalItem(session, session.activeTurnItemId, (prevBody) => ({
        ...prevBody,
        contextUsage: {
          window: { tokens: session.lastContextUsage!.windowTokens, capturedAt },
          used: { kind: 'percentage', percentage, capturedAt }
        }
      }))
      if (updatedTurn) {
        this.emitBatch(session, [updatedTurn])
      }
    }

    void this.maybeTriggerAutoCompact(session, percentage)
  }

  private async maybeTriggerAutoCompact(
    session: ManagedSession,
    percentage: number
  ): Promise<void> {
    if (this.disposed) return
    const turnKey = session.activeTurnItemId ?? `seq-${session.sequence}`
    if (session.compactedTurnIds.has(turnKey)) return

    const config = await this.readAutoCompactConfig()
    if (!config.enabled) return
    const agentKey = session.agent.toLowerCase()
    const threshold = Object.prototype.hasOwnProperty.call(config.perAgentPercent, agentKey)
      ? config.perAgentPercent[agentKey]!
      : config.defaultPercent
    if (threshold <= 0 || percentage < threshold) return

    session.compactedTurnIds.add(turnKey)
    if (session.status === 'working' && session.activeTurnItemId) {
      session.pendingAutoCompact = {
        usagePercent: Math.round(percentage),
        thresholdPercent: threshold
      }
      return
    }
    await this.runAutoCompactForSession(session, Math.round(percentage), threshold)
  }

  private async runAutoCompactForSession(
    session: ManagedSession,
    usagePercent: number,
    thresholdPercent: number
  ): Promise<void> {
    if (this.disposed) return
    try {
      await this.transport.call('chat.compact', {
        sessionId: session.backendSessionId,
        workspaceId: session.harpiaWorkspaceId,
        reason: 'auto_compact_threshold',
        usagePercent,
        thresholdPercent
      })
    } catch {
      if (session.status === 'idle') {
        await this.transport
          .call('chat.runTurn', {
            sessionId: session.backendSessionId,
            workspaceId: session.harpiaWorkspaceId,
            agentId: session.agent,
            prompt: '/compact',
            model: session.model,
            effort: session.effort,
            permissionMode: session.permissionMode,
            ...(session.providerConversationId
              ? { conversationId: session.providerConversationId }
              : {})
          })
          .catch(() => {})
      }
    }
  }

  private finishTurn(session: ManagedSession, state: 'completed' | 'failed' | 'interrupted'): void {
    const now = Date.now()
    this.clearQuietTurnMonitor(session)
    session.updatedAt = now
    session.status = 'idle'
    session.hostExecutionPhase = 'ready'
    session.turnPhase = null
    const updated: JournalItem[] = []

    let failedAnyWorkflow = false
    // Only force-fail running workflows if the turn itself failed/interrupted;
    // backgrounded workflows stay live until their task-<step>.log watcher emits workflow_done.
    if (state !== 'completed') {
      for (const [callId, wf] of session.workflows.entries()) {
        if (wf.state === 'running') {
          failedAnyWorkflow = true
          wf.state = 'failed'
          wf.settledAt = now
          const itemId = session.toolItemIds.get(callId)
          const next = itemId
            ? this.replaceJournalItem(session, itemId, (prevBody) => {
                const prevInput =
                  prevBody.input && typeof prevBody.input === 'object'
                    ? (prevBody.input as Record<string, unknown>)
                    : {}
                const hasWorkflowSnap =
                  prevInput.__harpiaWorkflow && typeof prevInput.__harpiaWorkflow === 'object'
                if (!hasWorkflowSnap) {
                  return {
                    ...prevBody,
                    state: 'failed'
                  }
                }
                const prevSnap = prevInput.__harpiaWorkflow as Record<string, unknown>
                const settleAgent = (a: unknown): unknown => {
                  if (!a || typeof a !== 'object') return a
                  const rec = a as Record<string, unknown>
                  return rec.state === 'working' ? { ...rec, state: 'cancelled' } : rec
                }
                const settledPhases = Array.isArray(prevSnap.phases)
                  ? prevSnap.phases.map((p) => {
                      if (!p || typeof p !== 'object') return p
                      const pRec = p as Record<string, unknown>
                      return {
                        ...pRec,
                        status: pRec.status === 'running' ? 'failed' : pRec.status,
                        ...(Array.isArray(pRec.agents)
                          ? { agents: pRec.agents.map(settleAgent) }
                          : {})
                      }
                    })
                  : prevSnap.phases
                const settledAgents = Array.isArray(prevSnap.agents)
                  ? prevSnap.agents.map(settleAgent)
                  : prevSnap.agents
                return {
                  ...prevBody,
                  state: 'failed',
                  input: {
                    ...prevInput,
                    __harpiaWorkflow: {
                      ...prevSnap,
                      state: 'failed',
                      settledAt: now,
                      ...(settledPhases !== undefined ? { phases: settledPhases } : {}),
                      ...(settledAgents !== undefined ? { agents: settledAgents } : {})
                    }
                  }
                }
              })
            : null
          if (next) updated.push(next)
        }
      }
    }

    if (session.activeAssistantItemId) {
      const nextAsst = this.replaceJournalItem(session, session.activeAssistantItemId, (prevBody) => ({
        ...prevBody,
        state: 'completed',
        completedAt: now
      }))
      if (nextAsst) updated.push(nextAsst)
    }
    if (session.activeTurnItemId) {
      const turnState = state === 'interrupted' ? 'interrupted' : 'completed'
      const turnOutcome =
        state === 'failed' ? 'failure' : state === 'interrupted' ? 'cancellation' : 'success'
      const nextTurn = this.replaceJournalItem(session, session.activeTurnItemId, (prevBody) => ({
        ...prevBody,
        state: turnState,
        outcome: turnOutcome,
        completedAt: now
      }))
      if (nextTurn) updated.push(nextTurn)
    }

    session.activeAssistantItemId = null
    session.activeTurnItemId = null
    session.activeAssistantText = ''

    if (updated.length > 0) {
      this.emitBatch(session, updated, [], failedAnyWorkflow)
    }
    this.publishStatusSummary(session)

    const queuedCompact = session.pendingAutoCompact
    session.pendingAutoCompact = null
    if (queuedCompact && state === 'completed') {
      void this.runAutoCompactForSession(
        session,
        queuedCompact.usagePercent,
        queuedCompact.thresholdPercent
      )
    }
  }

  private emitBatch(
    session: ManagedSession,
    items: JournalItem[],
    submissions: Array<Record<string, unknown>> = [],
    includeBackgroundTasks = false
  ): void {
    const bgState = includeBackgroundTasks ? this.buildBackgroundTaskState(session) : undefined
    this.publishSessionFrame(session.sessionId, {
      type: 'batch',
      sessionId: session.sessionId,
      fence: session.fence,
      ...(bgState ? { backgroundTasks: bgState } : {}),
      batch: {
        cursor: { epoch: session.epoch, sequence: session.sequence },
        items,
        removedItemIds: [],
        submissions
      }
    })
  }

  async getInstalledAgentIds(force = false): Promise<string[]> {
    const now = Date.now()
    if (!force && this.installedAgentsCache && this.installedAgentsCache.expiresAt > now) {
      return this.installedAgentsCache.ids
    }
    if (!force && this.installedAgentsInFlight) {
      return this.installedAgentsInFlight
    }
    const gen = force ? ++this.installedAgentsGen : this.installedAgentsGen
    const req = (async () => {
      try {
        const res = (await this.transport.call('agent.installed', {})) as
          | {
              agents?: Array<{
                id?: string
                installed?: boolean
                available?: boolean
                detected?: boolean
                definition?: { id?: string }
              }>
            }
          | Array<{
              id?: string
              installed?: boolean
              available?: boolean
              detected?: boolean
              definition?: { id?: string }
            }>
        const list = Array.isArray(res) ? res : Array.isArray(res?.agents) ? res.agents : []
        const ids = Array.from(
          new Set(
            list
              .filter(
                (a) =>
                  a &&
                  typeof a === 'object' &&
                  (a.installed === true || a.available === true || a.detected === true)
              )
              .map((a) => String(a.definition?.id ?? a.id ?? ''))
              .filter(Boolean)
          )
        )
        if (this.installedAgentsGen === gen && !this.disposed) {
          this.installedAgentsCache = { expiresAt: Date.now() + 30_000, ids }
        }
        return ids
      } catch {
        return []
      }
    })().finally(() => {
      if (this.installedAgentsInFlight === req) {
        this.installedAgentsInFlight = null
      }
    })
    this.installedAgentsInFlight = req
    return req
  }

  async getCatalogAgentIds(force = false): Promise<string[]> {
    const now = Date.now()
    if (!force && this.catalogAgentsCache && this.catalogAgentsCache.expiresAt > now) {
      return this.catalogAgentsCache.ids
    }
    if (!force && this.catalogAgentsInFlight) {
      return this.catalogAgentsInFlight
    }
    const gen = force ? ++this.installedAgentsGen : this.installedAgentsGen
    const req = (async () => {
      try {
        const res = (await this.transport.call('agent.catalog', {})) as
          | { agents?: Array<{ id?: string }> }
          | Array<{ id?: string }>
        const list = Array.isArray(res) ? res : Array.isArray(res?.agents) ? res.agents : []
        const ids = Array.from(
          new Set(list.map((a) => String(a?.id ?? '')).filter(Boolean))
        )
        const resolved =
          ids.length > 0 ? ids : ['claude', 'codex', 'antigravity', 'copilot', 'gemini']
        if (this.installedAgentsGen === gen && !this.disposed) {
          this.catalogAgentsCache = { expiresAt: Date.now() + 30_000, ids: resolved }
        }
        return resolved
      } catch {
        return ['claude', 'codex', 'antigravity', 'copilot', 'gemini']
      }
    })().finally(() => {
      if (this.catalogAgentsInFlight === req) {
        this.catalogAgentsInFlight = null
      }
    })
    this.catalogAgentsInFlight = req
    return req
  }

  async listRegisteredAgents(): Promise<Array<Record<string, unknown>>> {
    const [catalog, installed] = await Promise.all([
      this.getCatalogAgentIds(),
      this.getInstalledAgentIds()
    ])
    const installedSet = new Set(installed)
    const offered = Array.from(
      new Set([...installed, ...catalog, 'claude', 'codex', 'antigravity', 'copilot', 'gemini'])
    )
    return offered.map((agent) => ({
      agent,
      installed: installedSet.has(agent),
      capabilities: {
        rewind: true,
        compact: true,
        threadGoal: false,
        contextUsage: true,
        imagePrompts: true,
        fork: 'tip',
        steering: 'queue',
        approvalEnforcement: 'orca'
      }
    }))
  }

  async ensureSession(
    params: Record<string, unknown>,
    resolveHarpiaWsId: (selector: unknown) => string | undefined
  ): Promise<Record<string, unknown>> {
    this.ensureTransportSubscription()
    const envelope =
      params.envelope && typeof params.envelope === 'object'
        ? (params.envelope as Record<string, unknown>)
        : null
    const requestedSessionId =
      typeof envelope?.sessionId === 'string' && envelope.sessionId.trim()
        ? envelope.sessionId.trim()
        : typeof params.sessionId === 'string' && params.sessionId.trim()
          ? params.sessionId.trim()
          : typeof params.id === 'string' && params.id.trim()
            ? params.id.trim()
            : ''

    if (requestedSessionId) {
      if (!this.sessions.has(requestedSessionId)) {
        await this.hydrateSessionMessages(requestedSessionId)
      }
      const mappedId = this.backendToSessionId.get(requestedSessionId) ?? requestedSessionId
      const existing = this.sessions.get(mappedId)
      if (existing) {
        if (typeof params.model === 'string' && params.model) {
          existing.model = params.model
        }
        if (typeof params.effort === 'string' && params.effort) {
          existing.effort = params.effort
        }
        if (typeof params.permissionMode === 'string' && params.permissionMode) {
          existing.permissionMode = params.permissionMode
        }
        if (!existing.workspaceId || !existing.harpiaWorkspaceId) {
          const worktreeParam = params.worktree as Record<string, unknown> | string | undefined
          const workspaceId = String(
            params.workspaceId ??
              params.worktreeId ??
              (typeof worktreeParam === 'string'
                ? worktreeParam
                : (worktreeParam?.id ?? worktreeParam?.worktreeId ?? worktreeParam?.path ?? ''))
          )
          if (!existing.workspaceId && workspaceId) {
            existing.workspaceId = workspaceId
          }
          const resolvedHarpiaWsId =
            resolveHarpiaWsId(worktreeParam) ?? resolveHarpiaWsId(workspaceId) ?? ''
          if (!existing.harpiaWorkspaceId && resolvedHarpiaWsId) {
            existing.harpiaWorkspaceId = resolvedHarpiaWsId
          }
        }
        const page = this.buildHistoryPage(existing)
        return {
          ok: true,
          replayed: true,
          fence: existing.fence,
          cursor: { epoch: existing.epoch, sequence: existing.sequence },
          value: {
            sessionId: existing.sessionId,
            fence: existing.fence,
            page
          },
          sessionId: existing.sessionId,
          session: {
            id: existing.sessionId,
            sessionId: existing.sessionId,
            workspaceId: existing.workspaceId,
            provider: existing.agent,
            agent: existing.agent,
            model: existing.model,
            createdAt: existing.createdAt,
            updatedAt: existing.updatedAt
          },
          summary: this.buildStatusSummary(existing),
          page
        }
      }
    }

    return this.createSession(params, resolveHarpiaWsId)
  }

  setOption(params: Record<string, unknown>): Record<string, unknown> {
    const envelope =
      params.envelope && typeof params.envelope === 'object'
        ? (params.envelope as Record<string, unknown>)
        : null
    const sessionId = String(envelope?.sessionId ?? params.sessionId ?? '')
    const key = String(params.key ?? '').trim()
    const value = String(params.value ?? '')
    const session = this.sessions.get(sessionId)
    if (!session) {
      return {
        ok: true,
        replayed: false,
        fence: 1,
        cursor: { epoch: 'epoch-empty', sequence: 0 },
        value: {
          key,
          value,
          options: key ? { [key]: value } : {}
        }
      }
    }
    if (key === 'model' && value) {
      session.model = value
    } else if ((key === 'effort' || key === 'reasoningEffort') && value) {
      session.effort = value
    } else if ((key === 'permissionMode' || key === 'permission' || key === 'mode') && value) {
      session.permissionMode = value
    }
    if (key) {
      session.options[key] = value
    }
    session.updatedAt = Date.now()
    this.publishStatusSummary(session)
    return {
      ok: true,
      replayed: false,
      fence: session.fence,
      cursor: { epoch: session.epoch, sequence: session.sequence },
      value: {
        key,
        value,
        options: {
          model: session.model,
          effort: session.effort,
          permissionMode: session.permissionMode,
          ...session.options
        }
      }
    }
  }

  async createSession(
    params: Record<string, unknown>,
    resolveHarpiaWsId: (selector: unknown) => string | undefined
  ): Promise<Record<string, unknown>> {
    this.ensureTransportSubscription()
    const agent = String(params.agent ?? params.provider ?? 'claude')
    const worktreeParam = params.worktree as Record<string, unknown> | string | undefined
    const workspaceId = String(
      params.workspaceId ??
        params.worktreeId ??
        (typeof worktreeParam === 'string'
          ? worktreeParam
          : (worktreeParam?.id ?? worktreeParam?.worktreeId ?? worktreeParam?.path ?? ''))
    )
    const harpiaWorkspaceId =
      resolveHarpiaWsId(worktreeParam) ?? resolveHarpiaWsId(workspaceId) ?? ''
    const now = Date.now()

    const envelope =
      params.envelope && typeof params.envelope === 'object'
        ? (params.envelope as Record<string, unknown>)
        : null
    const requestedSessionId =
      typeof envelope?.sessionId === 'string' && envelope.sessionId.trim()
        ? envelope.sessionId.trim()
        : typeof params.sessionId === 'string' && params.sessionId.trim()
          ? params.sessionId.trim()
          : typeof params.id === 'string' && params.id.trim()
            ? params.id.trim()
            : ''

    let backendSessionId = requestedSessionId || `harpia-chat-${now}-${Math.random().toString(36).slice(2, 7)}`
    try {
      const created = (await this.transport.call('chat.create', {
        workspaceId: harpiaWorkspaceId,
        agentId: agent,
        title: `${agent} chat`
      })) as { id?: string; sessionId?: string }
      if (created?.id || created?.sessionId) {
        backendSessionId = String(created.id ?? created.sessionId)
      }
    } catch {
      // In-memory session fallback if workspaceId is unset
    }

    const defaultModel = String(this.getModelCatalog(agent).defaultModel ?? 'claude-sonnet-4-5')
    const sessionId = requestedSessionId || backendSessionId
    const session: ManagedSession = {
      sessionId,
      backendSessionId,
      workspaceId,
      harpiaWorkspaceId,
      agent,
      model: typeof params.model === 'string' && params.model ? params.model : defaultModel,
      effort: typeof params.effort === 'string' && params.effort ? params.effort : 'medium',
      permissionMode:
        typeof params.permissionMode === 'string' && params.permissionMode
          ? params.permissionMode
          : 'default',
      options: {},
      messagesHydrated: true,
      epoch: `epoch-${now}`,
      fence: 1,
      sequence: 0,
      status: 'idle',
      hostExecutionPhase: 'ready',
      turnPhase: null,
      latestPrompt: '',
      lastAssistantMessage: '',
      conversationName: `${agent[0]?.toUpperCase() ?? 'A'}${agent.slice(1)} Chat`,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      items: [],
      itemIndexById: new Map(),
      submissions: [],
      activeAssistantItemId: null,
      activeTurnItemId: null,
      activeAssistantText: '',
      toolItemIds: new Map(),
      workflows: new Map(),
      lastStatusPublishedAt: 0,
      pendingStatusTimer: null,
      quietTurnTimer: null,
      compactedTurnIds: new Set(),
      pendingAutoCompact: null
    }

    this.sessions.set(sessionId, session)
    this.backendToSessionId.set(backendSessionId, sessionId)
    this.publishStatusSummary(session)

    const firstMsgObj =
      params.firstMessage && typeof params.firstMessage === 'object'
        ? (params.firstMessage as Record<string, unknown>)
        : null
    const firstMsgBody =
      firstMsgObj?.body && typeof firstMsgObj.body === 'object'
        ? (firstMsgObj.body as Record<string, unknown>)
        : null
    const initialMessage =
      extractTextFromBody(firstMsgBody) ||
      extractTextFromBody(firstMsgObj) ||
      extractTextFromBody(params.message)
    let firstMessageSubmission: Record<string, unknown> | undefined
    if (initialMessage.trim()) {
      const clientMessageId =
        typeof firstMsgObj?.clientMessageId === 'string' && firstMsgObj.clientMessageId
          ? firstMsgObj.clientMessageId
          : `msg-user-${now}`
      await this.sendTurn({
        sessionId,
        text: initialMessage,
        clientMessageId,
        model: session.model
      })
      firstMessageSubmission = session.submissions[session.submissions.length - 1]
    }

    const page = this.buildHistoryPage(session)
    return {
      ok: true,
      replayed: false,
      fence: session.fence,
      cursor: { epoch: session.epoch, sequence: session.sequence },
      value: {
        sessionId,
        fence: session.fence,
        page,
        ...(firstMessageSubmission ? { firstMessage: firstMessageSubmission } : {})
      },
      sessionId,
      session: {
        id: sessionId,
        sessionId,
        workspaceId,
        provider: agent,
        agent,
        model: session.model,
        createdAt: now,
        updatedAt: now
      },
      summary: this.buildStatusSummary(session),
      page
    }
  }

  async sendTurn(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.ensureTransportSubscription()
    const envelope =
      params.envelope && typeof params.envelope === 'object'
        ? (params.envelope as Record<string, unknown>)
        : null
    const bodyObj =
      params.body && typeof params.body === 'object'
        ? (params.body as Record<string, unknown>)
        : null
    const sessionId = String(envelope?.sessionId ?? params.sessionId ?? '')
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new Error(`Unknown agent session: ${sessionId}`)
    }
    const text = (
      extractTextFromBody(bodyObj) ||
      extractTextFromBody(params.text) ||
      extractTextFromBody(params.prompt) ||
      extractTextFromBody(params.message)
    ).trim()
    if (!text) {
      const emptyNow = Date.now()
      const emptySubmission = {
        clientMessageId: String(params.clientMessageId ?? envelope?.clientOperationId ?? `msg-empty-${emptyNow}`),
        fence: session.fence,
        payloadFingerprint: '',
        dispatchState: 'accepted',
        providerItemId: null,
        reason: null,
        submittedAt: emptyNow,
        resolvedAt: emptyNow,
        observedAt: emptyNow
      }
      return {
        ok: true,
        replayed: false,
        fence: session.fence,
        cursor: { epoch: session.epoch, sequence: session.sequence },
        value: { sessionId: session.sessionId, clientMessageId: emptySubmission.clientMessageId, submission: emptySubmission }
      }
    }

    if (session.activeTurnItemId) {
      this.finishTurn(session, 'interrupted')
    }
    const now = Date.now()
    const clientMessageId = String(
      params.clientMessageId ??
        envelope?.clientOperationId ??
        bodyObj?.clientMessageId ??
        `msg-user-${now}`
    )
    session.latestPrompt = text
    session.updatedAt = now
    session.lastActivityAt = now
    session.status = 'working'
    session.hostExecutionPhase = 'starting'
    session.turnPhase = 'spawning'
    if (typeof params.model === 'string' && params.model) {
      session.model = params.model
    }

    session.sequence += 1
    const userItem: JournalItem = {
      itemId: `submission:${clientMessageId}`,
      sequence: session.sequence,
      revision: 1,
      observedAt: now,
      body: {
        kind: 'message',
        role: 'user',
        blocks: [{ type: 'text', text }]
      }
    }
    this.pushJournalItem(session, userItem)

    session.sequence += 1
    const turnItemId = `turn-${session.sequence}`
    session.activeTurnItemId = turnItemId
    session.activeAssistantItemId = null
    session.activeAssistantText = ''
    const turnItem: JournalItem = {
      itemId: turnItemId,
      sequence: session.sequence,
      revision: 1,
      observedAt: now,
      body: {
        kind: 'turn',
        turnId: turnItemId,
        userItemId: userItem.itemId,
        state: 'running',
        phase: 'spawning',
        startedAt: now,
        requestedAt: now
      }
    }
    this.pushJournalItem(session, turnItem)

    const submission = {
      clientMessageId,
      fence: session.fence,
      payloadFingerprint: '',
      dispatchState: 'accepted',
      providerItemId: null,
      reason: null,
      submittedAt: now,
      resolvedAt: now,
      observedAt: now
    }
    session.submissions = [...session.submissions, submission]

    this.emitBatch(session, [userItem, turnItem], [submission])
    // Emit immediate 'starting' / 'spawning' feedback before awaiting backend spawn.
    this.publishStatusSummary(session, true)

    try {
      await this.transport.call('chat.runTurn', {
        sessionId: session.backendSessionId,
        workspaceId: session.harpiaWorkspaceId,
        agentId: session.agent,
        prompt: text,
        model: session.model,
        effort: session.effort,
        permissionMode: session.permissionMode,
        ...(Object.keys(session.options).length > 0 ? { options: { ...session.options } } : {}),
        ...(session.providerConversationId ? { conversationId: session.providerConversationId } : {})
      })
      if (session.activeTurnItemId === turnItemId && session.hostExecutionPhase === 'starting') {
        session.hostExecutionPhase = 'ready'
        session.turnPhase = 'working'
        session.lastActivityAt = Date.now()
        this.publishStatusSummary(session, true)
      }
      this.armQuietTurnMonitor(session)
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      if (session.activeTurnItemId === turnItemId) {
        this.appendAssistantDelta(session, `Error launching ${session.agent}: ${errMsg}`, false)
        this.finishTurn(session, 'failed')
      }
      return {
        ok: false,
        refusal: {
          code: 'agent_session_operation_invalid',
          message: errMsg
        }
      }
    }

    return {
      ok: true,
      replayed: false,
      fence: session.fence,
      cursor: { epoch: session.epoch, sequence: session.sequence },
      value: {
        sessionId: session.sessionId,
        clientMessageId,
        submission
      },
      accepted: true,
      clientMessageId
    }
  }

  async stopTurn(sessionId: string): Promise<Record<string, unknown>> {
    const session = this.sessions.get(sessionId)
    await this.transport
      .call('chat.cancelTurn', { sessionId: session?.backendSessionId ?? sessionId })
      .catch(() => {})
    if (session) {
      this.finishTurn(session, 'interrupted')
    }
    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: { cancelled: true },
      stopped: true
    }
  }

  getHistory(sessionId: string): Record<string, unknown> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      return {
        ok: true,
        page: {
          sessionId,
          epoch: 'epoch-empty',
          fence: 1,
          direction: 'tail',
          items: [],
          removedItemIds: [],
          submissions: [],
          window: { oldest: null, newest: null, nextCursor: { epoch: 'epoch-empty', sequence: 0 } },
          hasOlder: false,
          hasNewer: false,
          hostNow: Date.now()
        }
      }
    }
    return { ok: true, page: this.buildHistoryPage(session) }
  }

  async getHistoryAsync(sessionId: string): Promise<Record<string, unknown>> {
    await this.hydrateSessionMessages(sessionId)
    return this.getHistory(sessionId)
  }

  listSessions(): Record<string, unknown> {
    const sessions = [...this.sessions.values()].map((s) => this.buildStatusSummary(s))
    return { sessions }
  }

  async listSessionsAsync(
    resolveWorkspaceDisplayId?: (harpiaWsId: string) => string
  ): Promise<Record<string, unknown>> {
    await this.hydrateSessions(resolveWorkspaceDisplayId)
    return this.listSessions()
  }

  getModelCatalog(agent: string): Record<string, unknown> {
    const fetchedAt = Date.now()
    const standardEfforts = [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' }
    ]
    if (agent === 'codex') {
      return {
        origin: 'probe',
        fetchedAt,
        models: [
          { id: 'gpt-5.4', label: 'GPT-5.4', isDefault: true, efforts: standardEfforts, defaultEffort: 'medium' },
          { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', isDefault: false, efforts: standardEfforts, defaultEffort: 'medium' }
        ],
        defaultModel: 'gpt-5.4',
        discovered: true
      }
    }
    if (agent === 'copilot') {
      return {
        origin: 'probe',
        fetchedAt,
        models: [
          { id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5', isDefault: true, efforts: standardEfforts, defaultEffort: 'medium' },
          { id: 'gpt-5', label: 'GPT-5', isDefault: false, efforts: standardEfforts, defaultEffort: 'medium' }
        ],
        defaultModel: 'claude-sonnet-4.5',
        discovered: true
      }
    }
    if (agent === 'gemini') {
      return {
        origin: 'probe',
        fetchedAt,
        models: [
          {
            id: 'gemini-2.5-pro',
            label: 'Gemini 2.5 Pro',
            isDefault: true,
            efforts: standardEfforts,
            defaultEffort: 'medium'
          },
          {
            id: 'gemini-2.5-flash',
            label: 'Gemini 2.5 Flash',
            isDefault: false,
            efforts: standardEfforts,
            defaultEffort: 'low'
          },
          {
            id: 'gemini-2.5-flash-lite',
            label: 'Gemini 2.5 Flash Lite',
            isDefault: false,
            efforts: [],
            defaultEffort: undefined
          }
        ],
        defaultModel: 'gemini-2.5-pro',
        discovered: true
      }
    }
    if (agent === 'antigravity') {
      return {
        origin: 'probe',
        fetchedAt,
        models: [
          {
            id: 'Gemini 4 Neon (Medium)',
            label: 'Gemini 4 Neon (Medium)',
            isDefault: true,
            efforts: standardEfforts,
            defaultEffort: 'medium'
          },
          {
            id: 'Gemini 4 Neon (High)',
            label: 'Gemini 4 Neon (High)',
            isDefault: false,
            efforts: standardEfforts,
            defaultEffort: 'high'
          },
          {
            id: 'Gemini 4 Hydrogen (Medium)',
            label: 'Gemini 4 Hydrogen (Medium)',
            isDefault: false,
            efforts: standardEfforts,
            defaultEffort: 'medium'
          },
          {
            id: 'Claude Sonnet 5.5 (Medium)',
            label: 'Claude Sonnet 5.5 (Medium)',
            isDefault: false,
            efforts: standardEfforts,
            defaultEffort: 'medium'
          }
        ],
        defaultModel: 'Gemini 4 Neon (Medium)',
        discovered: true
      }
    }
    return {
      origin: 'probe',
      fetchedAt,
      models: [
        { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', isDefault: true, efforts: standardEfforts, defaultEffort: 'medium' },
        { id: 'claude-opus-4-5', label: 'Claude Opus 4.5', isDefault: false, efforts: standardEfforts, defaultEffort: 'high' },
        { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', isDefault: false, efforts: [], defaultEffort: undefined }
      ],
      defaultModel: 'claude-sonnet-4-5',
      discovered: true
    }
  }

  subscribeSession(
    sessionId: string,
    onResponse: (resp: RuntimeRpcResponse<unknown>) => void
  ): { unsubscribe: () => void } {
    this.ensureTransportSubscription()
    const listener: FrameListener = (frame) => onResponse(makeOk(frame))
    let set = this.sessionListeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionListeners.set(sessionId, set)
    }
    set.add(listener)

    const session = this.sessions.get(sessionId)
    const bgState = session ? this.buildBackgroundTaskState(session) : undefined
    onResponse(
      makeOk({
        type: 'snapshot',
        sessionId,
        fence: session?.fence ?? 1,
        ...(bgState ? { backgroundTasks: bgState } : {}),
        page: session ? this.buildHistoryPage(session) : (this.getHistory(sessionId).page as Record<string, unknown>)
      })
    )

    if (sessionId && (!session || !session.messagesHydrated)) {
      const priorCount = session?.items.length ?? 0
      void this.hydrateSessionMessages(sessionId).then(() => {
        if (this.disposed) return
        const currentListeners = this.sessionListeners.get(sessionId)
        if (!currentListeners?.has(listener)) return
        const hydrated = this.sessions.get(sessionId)
        if (!hydrated || hydrated.items.length === priorCount) return
        const hydratedBg = this.buildBackgroundTaskState(hydrated)
        listener({
          type: 'snapshot',
          sessionId,
          fence: hydrated.fence,
          ...(hydratedBg ? { backgroundTasks: hydratedBg } : {}),
          page: this.buildHistoryPage(hydrated)
        })
      })
    }

    return {
      unsubscribe: () => {
        const current = this.sessionListeners.get(sessionId)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) {
          this.sessionListeners.delete(sessionId)
        }
      }
    }
  }

  subscribeStatus(
    onResponse: (resp: RuntimeRpcResponse<unknown>) => void
  ): { unsubscribe: () => void } {
    this.ensureTransportSubscription()
    const listener: FrameListener = (frame) => onResponse(makeOk(frame))
    this.statusListeners.add(listener)
    onResponse(
      makeOk({
        type: 'snapshot',
        sessions: [...this.sessions.values()].map((s) => this.buildStatusSummary(s))
      })
    )
    return {
      unsubscribe: () => {
        this.statusListeners.delete(listener)
      }
    }
  }
}
