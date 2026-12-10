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

interface ManagedSession {
  sessionId: string
  backendSessionId: string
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
    this.sessionListeners.clear()
    this.statusListeners.clear()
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
      updatedAt: session.updatedAt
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
      this.emitBatch(session, [existing])
    }
    this.publishStatusSummary(session)
  }

  private finishTurn(session: ManagedSession, state: 'completed' | 'failed' | 'interrupted'): void {
    const now = Date.now()
    session.updatedAt = now
    session.status = 'idle'
    const updated: JournalItem[] = []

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
      submissions: [],
      activeAssistantItemId: null,
      activeTurnItemId: null,
      activeAssistantText: ''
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
        model: session.model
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
          { id: 'gemini-3-pro', label: 'Gemini 3 Pro', isDefault: true, efforts: standardEfforts, defaultEffort: 'medium' },
          { id: 'gemini-3-flash', label: 'Gemini 3 Flash', isDefault: false, efforts: standardEfforts, defaultEffort: 'low' }
        ],
        defaultModel: 'gemini-3-pro',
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
