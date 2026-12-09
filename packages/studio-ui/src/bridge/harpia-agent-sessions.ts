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
  itemIndexById: Map<string, number>
  submissions: Array<Record<string, unknown>>
  activeAssistantItemId: string | null
  activeTurnItemId: string | null
  activeAssistantText: string
  toolItemIds: Map<string, string>
  workflows: Map<string, TrackedWorkflow>
  lastStatusPublishedAt: number
  pendingStatusTimer: ReturnType<typeof setTimeout> | null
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

  constructor(transport: HarpiaTransport) {
    this.transport = transport
  }

  dispose(): void {
    this.transportUnsubscribe?.()
    this.transportUnsubscribe = null
    for (const s of this.sessions.values()) {
      if (s.pendingStatusTimer !== null) {
        clearTimeout(s.pendingStatusTimer)
        s.pendingStatusTimer = null
      }
    }
    this.sessionListeners.clear()
    this.statusListeners.clear()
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

  private publishStatusSummary(session: ManagedSession, immediate = true): void {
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

  private buildStatusSummary(session: ManagedSession): Record<string, unknown> {
    const runningWorkflows = [...session.workflows.values()].filter((w) => w.state === 'running')
    const settledWorkflows = [...session.workflows.values()].filter((w) => w.state !== 'running')
    const backgroundTasks =
      runningWorkflows.length > 0 || settledWorkflows.length > 0
        ? {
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
    if (
      effectiveName === 'invoke_subagent' ||
      effectiveName === 'browser_subagent' ||
      effectiveName === 'codebase_investigator' ||
      effectiveName === 'schedule'
    ) {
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
    this.emitBatch(session, batch)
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
      logs: Array.isArray(data.logs) ? data.logs.slice(-200) : [],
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
    this.emitBatch(session, batch)
    this.publishStatusSummary(session, kind !== 'workflow_update')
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
      this.pushJournalItem(session, item)
      session.lastAssistantMessage = chunk.slice(0, 240)
      this.emitBatch(session, [item])
    } else {
      const targetId = session.activeAssistantItemId
      session.activeAssistantText = `${session.activeAssistantText}${chunk}`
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
      session.lastAssistantMessage = session.activeAssistantText.slice(0, 240)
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
    const existing = session.items.find((i) => i.itemId === targetId)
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

  private finishTurn(session: ManagedSession, state: 'completed' | 'failed' | 'interrupted'): void {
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
          const next = itemId
            ? this.replaceJournalItem(session, itemId, (prevBody) => {
                const prevInput =
                  prevBody.input && typeof prevBody.input === 'object'
                    ? (prevBody.input as Record<string, unknown>)
                    : {}
                const prevSnap =
                  prevInput.__harpiaWorkflow && typeof prevInput.__harpiaWorkflow === 'object'
                    ? (prevInput.__harpiaWorkflow as Record<string, unknown>)
                    : {}
                return {
                  ...prevBody,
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
      const nextTurn = this.replaceJournalItem(session, session.activeTurnItemId, (prevBody) => ({
        ...prevBody,
        state: state === 'failed' ? 'completed' : state,
        ...(state === 'failed' ? { outcome: 'failed' } : { outcome: 'completed' }),
        completedAt: now
      }))
      if (nextTurn) updated.push(nextTurn)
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

  async getInstalledAgentIds(): Promise<string[]> {
    try {
      const res = (await this.transport.call('agent.catalog' as never, {} as never)) as
        | { agents?: Array<{ id?: string; installed?: boolean; available?: boolean; detected?: boolean }> }
        | Array<{ id?: string; installed?: boolean; available?: boolean; detected?: boolean }>
      const list = Array.isArray(res) ? res : (res?.agents ?? [])
      const installed = list
        .filter((a) => a.installed === true || a.available === true || a.detected === true)
        .map((a) => String(a.id ?? ''))
        .filter(Boolean)
      return installed.length > 0 ? installed : ['claude', 'antigravity', 'copilot']
    } catch {
      return ['claude', 'antigravity', 'copilot']
    }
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
      itemIndexById: new Map(),
      submissions: [],
      activeAssistantItemId: null,
      activeTurnItemId: null,
      activeAssistantText: '',
      toolItemIds: new Map(),
      workflows: new Map(),
      lastStatusPublishedAt: 0,
      pendingStatusTimer: null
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
        startedAt: now,
        requestedAt: now
      }
    }
    this.pushJournalItem(session, turnItem)

    const submission = {
      clientMessageId,
      dispatchState: 'accepted',
      observedAt: now
    }
    session.submissions = [...session.submissions, submission]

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
