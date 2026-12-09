import type { HarpiaTransport } from '@harpia/protocol'
import type { RuntimeRpcResponse } from '../shared/remote-runtime/rpc/runtime-rpc-envelope'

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
  epoch: string
  fence: number
  sequence: number
  status: 'idle' | 'working' | 'attention' | null
  latestPrompt: string
  lastAssistantMessage: string
  conversationName: string
  createdAt: number
  updatedAt: number
  items: JournalItem[]
  submissions: Array<Record<string, unknown>>
  activeAssistantItemId: string | null
  activeTurnItemId: string | null
  activeAssistantText: string
  toolItemIds: Map<string, string>
  workflows: Map<string, TrackedWorkflow>
}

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
  private installedAgentsCache: { expiresAt: number; ids: string[] } | null = null
  private installedAgentsInFlight: Promise<string[]> | null = null
  private installedAgentsGen = 0
  private readonly pendingDeltaSessions = new Set<string>()
  private deltaFlushRafId: number | null = null
  private readonly lastStatusPublishAt = new Map<string, number>()

  constructor(transport: HarpiaTransport) {
    this.transport = transport
  }

  invalidateCatalogCache(): void {
    this.installedAgentsGen += 1
    this.installedAgentsCache = null
    this.installedAgentsInFlight = null
  }

  dispose(): void {
    if (this.deltaFlushRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.deltaFlushRafId)
      this.deltaFlushRafId = null
    }
    this.pendingDeltaSessions.clear()
    this.lastStatusPublishAt.clear()
    this.transportUnsubscribe?.()
    this.transportUnsubscribe = null
    this.sessionListeners.clear()
    this.statusListeners.clear()
  }

  private flushPendingDeltas(sessionId?: string): void {
    if (sessionId) {
      if (!this.pendingDeltaSessions.delete(sessionId)) return
      const session = this.sessions.get(sessionId)
      if (!session || !session.activeAssistantItemId) return
      const existing = session.items.find((i) => i.itemId === session.activeAssistantItemId)
      if (existing) {
        this.emitBatch(session, [existing])
      }
      return
    }
    this.deltaFlushRafId = null
    if (this.pendingDeltaSessions.size === 0) return
    const ids = Array.from(this.pendingDeltaSessions)
    this.pendingDeltaSessions.clear()
    for (const id of ids) {
      const session = this.sessions.get(id)
      if (!session || !session.activeAssistantItemId) continue
      const existing = session.items.find((i) => i.itemId === session.activeAssistantItemId)
      if (existing) {
        this.emitBatch(session, [existing])
      }
    }
  }

  private scheduleDeltaFlush(session: ManagedSession, existing: JournalItem): void {
    if (typeof requestAnimationFrame !== 'function') {
      this.emitBatch(session, [existing])
      return
    }
    this.pendingDeltaSessions.add(session.sessionId)
    if (this.deltaFlushRafId === null) {
      this.deltaFlushRafId = requestAnimationFrame(() => this.flushPendingDeltas())
    }
  }

  private publishStatusSummaryThrottled(session: ManagedSession): void {
    const now = Date.now()
    const last = this.lastStatusPublishAt.get(session.sessionId) ?? 0
    if (now - last >= 250) {
      this.lastStatusPublishAt.set(session.sessionId, now)
      this.publishStatusSummary(session)
    }
  }

  private ensureTransportSubscription(): void {
    if (this.transportUnsubscribe) return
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
      } else if (topic === 'chat.status') {
        const st = String(payload.status ?? '')
        if (st === 'idle' || st === 'cancelled' || st === 'completed') {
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

  private publishStatusSummary(session: ManagedSession): void {
    const summary = this.buildStatusSummary(session)
    for (const fn of this.statusListeners) {
      fn({ type: 'status', session: summary })
    }
  }

  private buildStatusSummary(session: ManagedSession): Record<string, unknown> {
    const runningWorkflows = [...session.workflows.values()].filter((w) => w.state === 'running')
    const settledWorkflows = [...session.workflows.values()].filter((w) => w.state !== 'running')
    const backgroundTasks =
      runningWorkflows.length > 0 || settledWorkflows.length > 0
        ? {
            state: 'monitoring',
            tasks: runningWorkflows.map((w) => ({
              id: w.callId,
              kind: 'workflow',
              description: w.description,
              state: 'working',
              startedAt: w.startedAt,
              stoppable: false
            })),
            settledTasks: settledWorkflows.map((w) => ({
              id: w.callId,
              kind: 'workflow',
              description: w.description,
              state: w.state === 'failed' ? 'blocked' : 'done',
              startedAt: w.startedAt,
              stoppable: false
            })),
            supportsTaskStop: false,
            supportsStopAll: false
          }
        : undefined
    return {
      sessionId: session.sessionId,
      workspaceId: session.workspaceId,
      agent: session.agent,
      status: session.status,
      hostExecutionOwned: true,
      hostExecutionPhase: 'ready',
      latestPrompt: session.latestPrompt,
      model: session.model,
      effort: session.effort,
      permissionMode: session.permissionMode,
      lastAssistantMessage: session.lastAssistantMessage || undefined,
      conversationName: session.conversationName,
      updatedAt: session.updatedAt,
      ...(backgroundTasks ? { backgroundTasks } : {})
    }
  }

  private buildHistoryPage(session: ManagedSession): Record<string, unknown> {
    const oldest = session.items.length > 0
      ? { epoch: session.epoch, sequence: session.items[0].sequence }
      : null
    const newest = session.items.length > 0
      ? { epoch: session.epoch, sequence: session.items[session.items.length - 1].sequence }
      : null
    const nextCursor = { epoch: session.epoch, sequence: session.sequence }
    return {
      sessionId: session.sessionId,
      epoch: session.epoch,
      fence: session.fence,
      direction: 'tail',
      items: session.items,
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

  private closeActiveAssistantMessage(session: ManagedSession, now: number): JournalItem | null {
    if (!session.activeAssistantItemId) return null
    const existing = session.items.find((i) => i.itemId === session.activeAssistantItemId)
    session.activeAssistantItemId = null
    session.activeAssistantText = ''
    if (!existing) return null
    existing.revision += 1
    existing.body = {
      ...existing.body,
      state: 'completed',
      completedAt: now
    }
    return existing
  }

  private upsertToolCallItem(
    session: ManagedSession,
    kind: 'tool_call_start' | 'tool_call_done' | 'tool_call_error',
    data: Record<string, unknown>
  ): void {
    this.flushPendingDeltas(session.sessionId)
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
    const existing = existingId ? session.items.find((i) => i.itemId === existingId) : undefined
    if (existing) {
      existing.revision += 1
      existing.body = {
        ...existing.body,
        name,
        input,
        callId,
        state,
        ...(outputStr ? { output: this.makeBoundedOutput(outputStr) } : {})
      }
      batch.push(existing)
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
      session.items.push(item)
      batch.push(item)
    }
    this.emitBatch(session, batch)
    this.publishStatusSummary(session)
  }

  private upsertWorkflowItem(
    session: ManagedSession,
    kind: 'workflow_start' | 'workflow_update' | 'workflow_done' | 'workflow_error',
    data: Record<string, unknown>
  ): void {
    this.flushPendingDeltas(session.sessionId)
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
    // Ignore stale running updates once a workflow has already reached a terminal state.
    if (prevTracked && prevTracked.state !== 'running' && kind === 'workflow_update') {
      return
    }
    const startedAt = prevTracked?.startedAt ?? now
    const settledAt = wfState === 'running' ? undefined : (prevTracked?.settledAt ?? now)
    session.workflows.set(callId, {
      callId,
      description,
      state: wfState,
      startedAt,
      settledAt
    })

    const workflowSnapshot = {
      callId,
      conversationId: typeof data.conversationId === 'string' ? data.conversationId : '',
      stepIndex: typeof data.stepIndex === 'number' ? data.stepIndex : 0,
      description,
      state: wfState,
      startedAt,
      ...(settledAt !== undefined ? { settledAt } : {}),
      ...(typeof data.durationSeconds === 'number' ? { durationSeconds: data.durationSeconds } : {}),
      ...(typeof data.currentPhase === 'string' ? { currentPhase: data.currentPhase } : {}),
      phases: Array.isArray(data.phases) ? data.phases : [],
      agents: Array.isArray(data.agents) ? data.agents : [],
      logs: Array.isArray(data.logs) ? data.logs : [],
      ...(typeof data.output === 'string' ? { output: data.output } : {}),
      ...(typeof data.logPath === 'string' ? { logPath: data.logPath } : {})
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

    const existingId = session.toolItemIds.get(callId)
    const existing = existingId ? session.items.find((i) => i.itemId === existingId) : undefined
    if (existing) {
      existing.revision += 1
      existing.body = {
        ...existing.body,
        kind: 'tool-call',
        name: 'run_workflow',
        callId,
        state: wfState,
        input: toolInput,
        ...(rawOutput ? { output: this.makeBoundedOutput(rawOutput) } : {})
      }
      batch.push(existing)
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
      session.items.push(item)
      batch.push(item)
    }
    this.emitBatch(session, batch)
    this.publishStatusSummary(session)
  }

  private appendAssistantDelta(session: ManagedSession, chunk: string, isThinking: boolean): void {
    const now = Date.now()
    session.updatedAt = now
    if (!session.activeAssistantItemId) {
      session.sequence += 1
      const itemId = `msg-asst-${session.sequence}`
      session.activeAssistantItemId = itemId
      session.activeAssistantText = chunk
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
      session.items.push(item)
      session.lastAssistantMessage = chunk.slice(0, 240)
      this.emitBatch(session, [item])
      this.lastStatusPublishAt.set(session.sessionId, now)
      this.publishStatusSummary(session)
    } else {
      const existing = session.items.find((i) => i.itemId === session.activeAssistantItemId)
      if (!existing) return
      session.activeAssistantText = `${session.activeAssistantText}${chunk}`
      existing.revision += 1
      const prevBlocks = Array.isArray(existing.body.blocks)
        ? ([...existing.body.blocks] as Array<Record<string, unknown>>)
        : []
      const targetType = isThinking ? 'thinking' : 'text'
      const lastBlock = prevBlocks[prevBlocks.length - 1]
      if (lastBlock && lastBlock.type === targetType) {
        lastBlock.text = `${String(lastBlock.text ?? '')}${chunk}`
      } else {
        prevBlocks.push({ type: targetType, text: chunk })
      }
      existing.body = {
        ...existing.body,
        blocks: prevBlocks
      }
      session.lastAssistantMessage = session.activeAssistantText.slice(0, 240)
      this.scheduleDeltaFlush(session, existing)
      this.publishStatusSummaryThrottled(session)
    }
  }

  /** Reconciles the active assistant message against the provider's authoritative full text so no trailing tokens are ever cut off. */
  private reconcileFinalAssistantText(session: ManagedSession, finalText: string): void {
    this.flushPendingDeltas(session.sessionId)
    const trimmed = finalText
    if (!trimmed) return
    if (!session.activeAssistantItemId) {
      this.appendAssistantDelta(session, trimmed, false)
      return
    }
    const existing = session.items.find((i) => i.itemId === session.activeAssistantItemId)
    if (!existing) {
      this.appendAssistantDelta(session, trimmed, false)
      return
    }
    const prevBlocks = Array.isArray(existing.body.blocks)
      ? ([...existing.body.blocks] as Array<Record<string, unknown>>)
      : []
    const lastTextIndex = [...prevBlocks]
      .reverse()
      .findIndex((b) => b && b.type === 'text')
    const targetIdx = lastTextIndex === -1 ? -1 : prevBlocks.length - 1 - lastTextIndex
    const currentText = targetIdx >= 0 ? String(prevBlocks[targetIdx].text ?? '') : ''
    if (currentText === trimmed) {
      return
    }
    // Only overwrite when the authoritative text is longer (fills missing tail) or replaces a prefix.
    if (trimmed.length >= currentText.length || trimmed.startsWith(currentText)) {
      if (targetIdx >= 0) {
        prevBlocks[targetIdx] = { ...prevBlocks[targetIdx], type: 'text', text: trimmed }
      } else {
        prevBlocks.push({ type: 'text', text: trimmed })
      }
      session.activeAssistantText = trimmed
      session.lastAssistantMessage = trimmed.slice(0, 240)
      existing.revision += 1
      existing.body = {
        ...existing.body,
        blocks: prevBlocks
      }
      this.emitBatch(session, [existing])
      this.publishStatusSummary(session)
    }
  }

  private finishTurn(session: ManagedSession, state: 'completed' | 'failed' | 'interrupted'): void {
    this.flushPendingDeltas(session.sessionId)
    this.lastStatusPublishAt.delete(session.sessionId)
    const now = Date.now()
    session.updatedAt = now
    session.status = 'idle'
    const updated: JournalItem[] = []

    // Only force-fail running workflows if the turn itself failed/interrupted;
    // backgrounded workflows stay live until their task-<step>.log watcher emits workflow_done.
    if (state !== 'completed') {
      for (const [callId, wf] of session.workflows.entries()) {
        if (wf.state === 'running') {
          wf.state = 'failed'
          wf.settledAt = now
          const itemId = session.toolItemIds.get(callId)
          const item = itemId ? session.items.find((i) => i.itemId === itemId) : undefined
          if (item && item.body.kind === 'tool-call') {
            item.revision += 1
            const prevInput =
              item.body.input && typeof item.body.input === 'object'
                ? (item.body.input as Record<string, unknown>)
                : {}
            const prevSnap =
              prevInput.__harpiaWorkflow && typeof prevInput.__harpiaWorkflow === 'object'
                ? (prevInput.__harpiaWorkflow as Record<string, unknown>)
                : {}
            item.body = {
              ...item.body,
              state: 'failed',
              input: {
                ...prevInput,
                __harpiaWorkflow: {
                  ...prevSnap,
                  state: 'failed',
                  settledAt: now
                }
              }
            }
            updated.push(item)
          }
        }
      }
    }

    if (session.activeAssistantItemId) {
      const asst = session.items.find((i) => i.itemId === session.activeAssistantItemId)
      if (asst) {
        asst.revision += 1
        asst.body = {
          ...asst.body,
          state: 'completed',
          completedAt: now
        }
        updated.push(asst)
      }
    }
    if (session.activeTurnItemId) {
      const turn = session.items.find((i) => i.itemId === session.activeTurnItemId)
      if (turn) {
        turn.revision += 1
        turn.body = {
          ...turn.body,
          state: state === 'failed' ? 'completed' : state,
          ...(state === 'failed' ? { outcome: 'failed' } : { outcome: 'completed' }),
          completedAt: now
        }
        updated.push(turn)
      }
    }

    session.activeAssistantItemId = null
    session.activeTurnItemId = null
    session.activeAssistantText = ''

    if (updated.length > 0) {
      this.emitBatch(session, updated)
    }
    this.publishStatusSummary(session)
  }

  private emitBatch(session: ManagedSession, items: JournalItem[]): void {
    this.publishSessionFrame(session.sessionId, {
      type: 'batch',
      sessionId: session.sessionId,
      fence: session.fence,
      batch: {
        cursor: { epoch: session.epoch, sequence: session.sequence },
        items,
        removedItemIds: [],
        submissions: session.submissions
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
        const res = (await this.transport.call('agent.catalog' as never, {} as never)) as
          | { agents?: Array<{ id?: string; installed?: boolean; available?: boolean; detected?: boolean }> }
          | Array<{ id?: string; installed?: boolean; available?: boolean; detected?: boolean }>
        const list = Array.isArray(res) ? res : (res?.agents ?? [])
        const installed = list
          .filter((a) => a.installed === true || a.available === true || a.detected === true)
          .map((a) => String(a.id ?? ''))
          .filter(Boolean)
        const ids = installed.length > 0 ? installed : ['claude', 'antigravity', 'copilot']
        if (this.installedAgentsGen === gen) {
          this.installedAgentsCache = { expiresAt: Date.now() + 30_000, ids }
        }
        return ids
      } catch {
        return ['claude', 'antigravity', 'copilot']
      }
    })().finally(() => {
      if (this.installedAgentsInFlight === req) {
        this.installedAgentsInFlight = null
      }
    })
    this.installedAgentsInFlight = req
    return req
  }

  async listRegisteredAgents(): Promise<Array<Record<string, unknown>>> {
    const installed = await this.getInstalledAgentIds()
    const offered = Array.from(new Set([...installed, 'claude', 'codex', 'antigravity', 'copilot', 'gemini']))
    return offered.map((agent) => ({
      agent,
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
      const created = (await this.transport.call('chat.create' as never, {
        workspaceId: harpiaWorkspaceId,
        agentId: agent,
        title: `${agent} chat`
      } as never)) as { id?: string; sessionId?: string }
      if (created?.id || created?.sessionId) {
        backendSessionId = String(created.id ?? created.sessionId)
      }
    } catch {
      // In-memory session fallback if workspaceId is unset
    }

    const sessionId = requestedSessionId || backendSessionId
    const session: ManagedSession = {
      sessionId,
      backendSessionId,
      workspaceId,
      harpiaWorkspaceId,
      agent,
      model: typeof params.model === 'string' && params.model ? params.model : 'claude-sonnet-4-5',
      effort: typeof params.effort === 'string' && params.effort ? params.effort : 'medium',
      permissionMode: 'default',
      epoch: `epoch-${now}`,
      fence: 1,
      sequence: 0,
      status: 'idle',
      latestPrompt: '',
      lastAssistantMessage: '',
      conversationName: `${agent[0]?.toUpperCase() ?? 'A'}${agent.slice(1)} Chat`,
      createdAt: now,
      updatedAt: now,
      items: [],
      submissions: [],
      activeAssistantItemId: null,
      activeTurnItemId: null,
      activeAssistantText: '',
      toolItemIds: new Map(),
      workflows: new Map()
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
      const emptySubmission = {
        clientMessageId: String(params.clientMessageId ?? envelope?.clientOperationId ?? `msg-empty-${Date.now()}`),
        dispatchState: 'accepted',
        observedAt: Date.now()
      }
      return {
        ok: true,
        replayed: false,
        fence: session.fence,
        cursor: { epoch: session.epoch, sequence: session.sequence },
        value: { sessionId: session.sessionId, clientMessageId: emptySubmission.clientMessageId, submission: emptySubmission }
      }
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
    session.status = 'working'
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
    session.items.push(userItem)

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
        startedAt: now,
        requestedAt: now
      }
    }
    session.items.push(turnItem)

    const submission = {
      clientMessageId,
      dispatchState: 'accepted',
      observedAt: now
    }
    session.submissions.push(submission)

    this.emitBatch(session, [userItem, turnItem])
    this.publishStatusSummary(session)

    try {
      await this.transport.call('chat.runTurn' as never, {
        sessionId: session.backendSessionId,
        workspaceId: session.harpiaWorkspaceId,
        agentId: session.agent,
        prompt: text,
        model: session.model,
        ...(session.providerConversationId ? { conversationId: session.providerConversationId } : {})
      } as never)
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      this.appendAssistantDelta(session, `Error launching ${session.agent}: ${errMsg}`, false)
      this.finishTurn(session, 'failed')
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
      .call('chat.cancelTurn' as never, { sessionId: session?.backendSessionId ?? sessionId } as never)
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

  listSessions(): Record<string, unknown> {
    const sessions = [...this.sessions.values()].map((s) => this.buildStatusSummary(s))
    return { sessions }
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
    onResponse(
      makeOk({
        type: 'snapshot',
        sessionId,
        fence: session?.fence ?? 1,
        page: session ? this.buildHistoryPage(session) : (this.getHistory(sessionId).page as Record<string, unknown>)
      })
    )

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
