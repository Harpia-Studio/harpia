import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../preload/api-types'
import type {
  NativeChatReadSessionOptions,
  NativeChatReadSessionResult,
  NativeChatSubscribeArgs,
  NativeChatSubscriptionFrame
} from '../preload/api/native-chat/native-chat-api'
import type { AgentType } from '../shared/agent-status/contracts/agent-status-types'
import type { NativeChatMessage } from '../shared/native-chat/native-chat-types'
import type { NativeChatVisualTheme } from '../shared/native-chat/visuals/native-chat-visual-shell'
import type { RuntimeRpcResponse } from './harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = ['nativeChat'] as const

export interface NormalizedTurnAttachment {
  kind: 'image' | 'file'
  path?: string
  url?: string
  name?: string
  mimeType?: string
  alt?: string
}

interface QueuedDraftEntry {
  messageId: string
  position: number
  text: string
  blocks: Array<Record<string, unknown>>
  attachments: NormalizedTurnAttachment[]
  state: 'waiting' | 'returned'
  createdAt: number
}

export interface AgentSessionRpcHelpers {
  resolveWorkspaceId?: (selector: unknown) => string | undefined
  resolveWorkspaceDisplayId?: (harpiaWsId: string) => string
  resolveWorkspacePath?: (harpiaWsId: string) => string | undefined
}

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
  conversationNameSource?: 'user'
  namingError?: { message: string; failedAt: number; output?: string }
  forkedFrom?: { sessionId: string; title?: string; atSequence?: number } | null
  closed?: boolean
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  lastRevealedAt?: number
  acknowledgedSequence: number
  items: JournalItem[]
  itemIndexById: Map<string, number>
  submissions: Array<Record<string, unknown>>
  queuedMessages: QueuedDraftEntry[]
  queuePaused: boolean
  pendingRequests: Map<string, Record<string, unknown>>
  threadGoal?: { objective: string; status: 'active' | 'paused' } | null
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

function extractSessionIdFromParams(params: Record<string, unknown>): string {
  const envelope =
    params.envelope && typeof params.envelope === 'object'
      ? (params.envelope as Record<string, unknown>)
      : null
  const raw =
    envelope?.sessionId ?? params.sessionId ?? params.threadId ?? params.id ?? ''
  return typeof raw === 'string' ? raw.trim() : ''
}

function isLikelyImagePath(pathOrName: string, mimeType?: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith('image/')) return true
  return /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif|avif|tiff?)$/i.test(pathOrName)
}

function detectImageMimeFromPath(pathOrName: string): string {
  const lower = pathOrName.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  if (lower.endsWith('.avif')) return 'image/avif'
  return 'image/png'
}

function extractAttachmentsFromTurnParams(
  params: Record<string, unknown>,
  bodyObj: Record<string, unknown> | null
): NormalizedTurnAttachment[] {
  const out: NormalizedTurnAttachment[] = []
  const seen = new Set<string>()
  const pushUnique = (entry: NormalizedTurnAttachment): void => {
    const key = `${entry.kind}:${entry.path ?? ''}:${entry.url ?? ''}`
    if ((!entry.path && !entry.url) || seen.has(key)) return
    seen.add(key)
    out.push(entry)
  }

  const pushRawItem = (raw: unknown, forceKind?: 'image' | 'file'): void => {
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) return
      const isUrl = /^https?:\/\/|^data:image\//i.test(trimmed)
      const kind = forceKind ?? (isLikelyImagePath(trimmed) || isUrl ? 'image' : 'file')
      pushUnique({
        kind,
        ...(isUrl ? { url: trimmed } : { path: trimmed }),
        ...(kind === 'image' && !isUrl ? { mimeType: detectImageMimeFromPath(trimmed) } : {})
      })
      return
    }
    if (!raw || typeof raw !== 'object') return
    const rec = raw as Record<string, unknown>
    const pathVal =
      typeof rec.path === 'string' && rec.path.trim()
        ? rec.path.trim()
        : typeof rec.filePath === 'string' && rec.filePath.trim()
          ? rec.filePath.trim()
          : undefined
    const urlVal =
      typeof rec.url === 'string' && rec.url.trim()
        ? rec.url.trim()
        : typeof rec.dataUrl === 'string' && rec.dataUrl.trim()
          ? rec.dataUrl.trim()
          : undefined
    const nameVal = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined
    const mimeVal =
      typeof rec.mimeType === 'string' && rec.mimeType.trim() ? rec.mimeType.trim() : undefined
    const altVal = typeof rec.alt === 'string' && rec.alt.trim() ? rec.alt.trim() : undefined
    const kind =
      forceKind ??
      (rec.type === 'image-ref' ||
      rec.type === 'image' ||
      rec.kind === 'image' ||
      isLikelyImagePath(pathVal ?? nameVal ?? '', mimeVal)
        ? 'image'
        : 'file')
    pushUnique({
      kind,
      ...(pathVal ? { path: pathVal } : {}),
      ...(urlVal ? { url: urlVal } : {}),
      ...(nameVal ? { name: nameVal } : {}),
      ...(mimeVal ? { mimeType: mimeVal } : kind === 'image' && pathVal ? { mimeType: detectImageMimeFromPath(pathVal) } : {}),
      ...(altVal ? { alt: altVal } : {})
    })
  }

  const blocks = Array.isArray(bodyObj?.blocks) ? bodyObj.blocks : []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    const rec = b as Record<string, unknown>
    if (rec.type === 'image-ref' || rec.type === 'image') {
      pushRawItem(rec, 'image')
    } else if (rec.type === 'file' || rec.type === 'attachment' || rec.type === 'file-ref') {
      pushRawItem(rec, 'file')
    }
  }

  for (const list of [params.attachments, bodyObj?.attachments]) {
    if (Array.isArray(list)) {
      for (const item of list) pushRawItem(item)
    }
  }
  for (const list of [params.images, bodyObj?.images]) {
    if (Array.isArray(list)) {
      for (const item of list) pushRawItem(item, 'image')
    }
  }
  for (const list of [params.filePaths, bodyObj?.filePaths]) {
    if (Array.isArray(list)) {
      for (const item of list) pushRawItem(item)
    }
  }
  return out
}

function deriveConversationTitleFromPrompt(prompt: string, fallbackAgent: string): string {
  const cleaned = prompt
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) {
    return `${fallbackAgent[0]?.toUpperCase() ?? 'A'}${fallbackAgent.slice(1)} Chat`
  }
  const firstSentence = cleaned.split(/(?<=[.!?])\s+/)[0] ?? cleaned
  const base = firstSentence.length >= 12 ? firstSentence : cleaned
  if (base.length <= 64) return base
  const cut = base.slice(0, 61)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > 24 ? cut.slice(0, lastSpace) : cut).trimEnd()}...`
}

function computeHexRevision(content: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (code + i) & 0xffff
    h2 = Math.imul(h2, 0x27d4eb2d)
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0')
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0')
  return `${p1}${p2}`
}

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
  private discoveredModelsCache: {
    expiresAt: number
    byProvider: Map<string, Record<string, unknown>>
    providers: Array<Record<string, unknown>>
  } | null = null
  private discoveredModelsInFlight: Promise<void> | null = null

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
    this.discoveredModelsCache = null
    this.discoveredModelsInFlight = null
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
            acknowledgedSequence: 0,
            items: [],
            itemIndexById: new Map(),
            submissions: [],
            queuedMessages: [],
            queuePaused: false,
            pendingRequests: new Map(),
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
            acknowledgedSequence: 0,
            items: [],
            itemIndexById: new Map(),
            submissions: [],
            queuedMessages: [],
            queuePaused: false,
            pendingRequests: new Map(),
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
      ...(session.conversationNameSource ? { conversationNameSource: session.conversationNameSource } : {}),
      ...(session.forkedFrom !== undefined ? { forkedFrom: session.forkedFrom } : {}),
      ...(session.namingError
        ? { namingError: { message: session.namingError.message, failedAt: session.namingError.failedAt } }
        : {}),
      updatedAt: session.updatedAt,
      ...(session.lastContextUsage ? { contextUsage: session.lastContextUsage } : {}),
      ...(runningTasks.length > 0 ? { backgroundTasks: runningTasks } : {})
    }
  }

  private formatQueuedMessagesForWire(session: ManagedSession): Array<Record<string, unknown>> {
    return session.queuedMessages.map((q, idx) => ({
      messageId: q.messageId,
      position: idx,
      state: q.state,
      body: {
        kind: 'message',
        role: 'user',
        blocks: q.blocks.length > 0 ? q.blocks : [{ type: 'text', text: q.text }]
      }
    }))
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
      queuedMessages: this.formatQueuedMessagesForWire(session),
      queuePause: session.queuePaused ? { reason: 'stopped' } : null,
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
      acknowledgedSequence: 0,
      items: [],
      itemIndexById: new Map(),
      submissions: [],
      queuedMessages: [],
      queuePaused: false,
      pendingRequests: new Map(),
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
    const initialAttachments = extractAttachmentsFromTurnParams(
      firstMsgObj ?? params,
      firstMsgBody
    )
    let firstMessageSubmission: Record<string, unknown> | undefined
    if (initialMessage.trim() || initialAttachments.length > 0) {
      const clientMessageId =
        typeof firstMsgObj?.clientMessageId === 'string' && firstMsgObj.clientMessageId
          ? firstMsgObj.clientMessageId
          : `msg-user-${now}`
      await this.sendTurn({
        sessionId,
        text: initialMessage,
        ...(firstMsgBody ? { body: firstMsgBody } : {}),
        ...(initialAttachments.length > 0 ? { attachments: initialAttachments } : {}),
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
    const attachments = extractAttachmentsFromTurnParams(params, bodyObj)

    if (!text && attachments.length === 0) {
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

    if (params.delivery === 'queue-if-active' && session.status === 'working') {
      return this.queuedMessageEnqueue({
        sessionId: session.sessionId,
        text,
        body: bodyObj ?? undefined,
        attachments
      })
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
    const filePaths = attachments
      .map((a) => a.path)
      .filter((p): p is string => typeof p === 'string' && p.length > 0)
    const images = attachments
      .filter((a) => a.kind === 'image')
      .map((a) => ({
        ...(a.path ? { path: a.path } : {}),
        ...(a.url ? { url: a.url } : {}),
        ...(a.mimeType ? { mimeType: a.mimeType } : {}),
        ...(a.alt ? { alt: a.alt } : {})
      }))
    const effectivePrompt =
      text ||
      (filePaths.length > 0
        ? `Inspect attached file(s): ${filePaths.join(', ')}`
        : 'Inspect attached image(s).')

    session.latestPrompt = effectivePrompt
    session.updatedAt = now
    session.lastActivityAt = now
    session.status = 'working'
    session.hostExecutionPhase = 'starting'
    session.turnPhase = 'spawning'
    if (typeof params.model === 'string' && params.model) {
      session.model = params.model
    }

    const userBlocks: Array<Record<string, unknown>> = []
    if (text) {
      userBlocks.push({ type: 'text', text })
    }
    for (const att of attachments) {
      if (att.kind === 'image') {
        userBlocks.push({
          type: 'image-ref',
          ...(att.path ? { path: att.path } : {}),
          ...(att.url ? { url: att.url } : {}),
          ...(att.alt ? { alt: att.alt } : {})
        })
      } else if (att.path) {
        userBlocks.push({
          type: 'file',
          path: att.path,
          ...(att.name ? { name: att.name } : {})
        })
      }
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
        blocks: userBlocks.length > 0 ? userBlocks : [{ type: 'text', text: effectivePrompt }]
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
        prompt: effectivePrompt,
        model: session.model,
        effort: session.effort,
        permissionMode: session.permissionMode,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(filePaths.length > 0 ? { filePaths } : {}),
        ...(images.length > 0 ? { images } : {}),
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
    const sessions = [...this.sessions.values()]
      .filter((s) => !s.closed)
      .map((s) => this.buildStatusSummary(s))
    return { sessions }
  }

  async listSessionsAsync(
    resolveWorkspaceDisplayId?: (harpiaWsId: string) => string
  ): Promise<Record<string, unknown>> {
    await this.hydrateSessions(resolveWorkspaceDisplayId)
    return this.listSessions()
  }

  private getFallbackModelCatalog(agent: string): Record<string, unknown> {
    const fetchedAt = Date.now()
    const normalized = agent.trim().toLowerCase() === 'agy' ? 'antigravity' : agent.trim().toLowerCase()
    const standardEfforts = [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' }
    ]
    if (normalized === 'codex') {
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
    if (normalized === 'copilot') {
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
    if (normalized === 'gemini') {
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
    if (normalized === 'opencode') {
      return {
        origin: 'probe',
        fetchedAt,
        models: [
          {
            id: 'anthropic/claude-sonnet-4-5',
            label: 'Claude Sonnet 4.5',
            isDefault: true,
            efforts: standardEfforts,
            defaultEffort: 'medium'
          },
          {
            id: 'openai/gpt-5.4',
            label: 'GPT-5.4',
            isDefault: false,
            efforts: standardEfforts,
            defaultEffort: 'medium'
          },
          {
            id: 'google/gemini-2.5-pro',
            label: 'Gemini 2.5 Pro',
            isDefault: false,
            efforts: standardEfforts,
            defaultEffort: 'medium'
          }
        ],
        defaultModel: 'anthropic/claude-sonnet-4-5',
        discovered: true
      }
    }
    if (normalized === 'antigravity') {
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

  getModelCatalog(agent: string): Record<string, unknown> {
    const normalized = agent.trim().toLowerCase() === 'agy' ? 'antigravity' : agent.trim().toLowerCase()
    const cached =
      this.discoveredModelsCache && this.discoveredModelsCache.expiresAt > Date.now()
        ? this.discoveredModelsCache.byProvider.get(normalized)
        : undefined
    if (cached) return cached
    return this.getFallbackModelCatalog(normalized)
  }

  async discoverModelsAsync(agent?: string, force = false): Promise<Record<string, unknown>> {
    const now = Date.now()
    if (force || !this.discoveredModelsCache || this.discoveredModelsCache.expiresAt <= now) {
      if (!this.discoveredModelsInFlight || force) {
        const req = (async () => {
          try {
            const raw = (await this.transport.call('chat.discoverModels', {
              ...(agent ? { provider: agent } : {})
            })) as {
              fetchedAt?: number
              providers?: Array<Record<string, unknown>>
            } | null
            if (raw && Array.isArray(raw.providers) && raw.providers.length > 0) {
              const fetchedAt = Number(raw.fetchedAt ?? Date.now())
              const byProvider = new Map<string, Record<string, unknown>>()
              for (const entry of raw.providers) {
                const prov = String(entry.provider ?? '').toLowerCase()
                if (!prov || !Array.isArray(entry.models)) continue
                byProvider.set(prov, {
                  origin: 'probe',
                  fetchedAt,
                  models: entry.models,
                  defaultModel: String(entry.defaultModel ?? ''),
                  installed: entry.installed === true,
                  resolvedPath: typeof entry.resolvedPath === 'string' ? entry.resolvedPath : null,
                  discovered: true
                })
              }
              if (!this.disposed && byProvider.size > 0) {
                this.discoveredModelsCache = {
                  expiresAt: Date.now() + 30_000,
                  byProvider,
                  providers: raw.providers
                }
              }
            }
          } catch {
            // Fall back cleanly to curated provider catalog when chat.discoverModels is unavailable.
          }
        })().finally(() => {
          if (this.discoveredModelsInFlight === req) {
            this.discoveredModelsInFlight = null
          }
        })
        this.discoveredModelsInFlight = req
      }
      await this.discoveredModelsInFlight
    }
    const target = agent ? agent : 'claude'
    const catalog = this.getModelCatalog(target)
    return {
      ...catalog,
      ...(this.discoveredModelsCache ? { providers: this.discoveredModelsCache.providers } : {})
    }
  }

  private collectMessagesForBackend(session: ManagedSession): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = []
    for (const item of session.items) {
      const kind = String(item.body.kind ?? '')
      if (kind === 'message') {
        const role = String(item.body.role ?? 'assistant')
        const content = extractTextFromBody(item.body)
        out.push({
          id: item.itemId,
          itemId: item.itemId,
          sequence: item.sequence,
          role,
          kind: 'message',
          content,
          timestamp: item.observedAt
        })
      } else if (kind === 'tool-call') {
        const toolName = String(item.body.name ?? 'tool')
        out.push({
          id: item.itemId,
          itemId: item.itemId,
          sequence: item.sequence,
          role: 'tool',
          kind: 'tool-call',
          toolName,
          content: '',
          timestamp: item.observedAt
        })
      }
    }
    return out
  }

  private publishResetFrame(session: ManagedSession, resetReason: string): void {
    const bgState = this.buildBackgroundTaskState(session)
    this.publishSessionFrame(session.sessionId, {
      type: 'reset',
      sessionId: session.sessionId,
      reset: resetReason,
      fence: session.fence,
      ...(bgState ? { backgroundTasks: bgState } : {}),
      queuedMessages: this.formatQueuedMessagesForWire(session),
      page: this.buildHistoryPage(session)
    })
  }

  async compactSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    await this.hydrateSessionMessages(sessionId)
    const session = this.sessions.get(sessionId)
    const instructions =
      typeof params.instructions === 'string' && params.instructions.trim()
        ? params.instructions.trim()
        : undefined
    const messages = session ? this.collectMessagesForBackend(session) : []
    const backendId = session?.backendSessionId ?? sessionId

    const rustResult = (await this.transport.call('chat.compact', {
      threadId: backendId,
      sessionId: backendId,
      ...(session?.harpiaWorkspaceId ? { workspaceId: session.harpiaWorkspaceId } : {}),
      messages,
      ...(instructions ? { instructions } : {})
    })) as Record<string, unknown>

    if (session) {
      const now = Date.now()
      const epochNum = Number(rustResult?.epoch ?? 0)
      session.epoch = epochNum > 0 ? `epoch-${epochNum}-${now}` : `epoch-${now}`
      session.fence += 1
      const summaryText =
        typeof rustResult?.summaryMessage === 'string' && rustResult.summaryMessage
          ? rustResult.summaryMessage
          : 'Conversation history compacted.'
      const keepRecent = Math.min(
        Number(rustResult?.keptRecentCount ?? 2),
        session.items.length
      )
      const keptTail = keepRecent > 0 ? session.items.slice(-keepRecent) : []
      session.items = []
      session.itemIndexById.clear()
      session.sequence += 1
      const summaryItem: JournalItem = {
        itemId: `compact-${session.sequence}`,
        sequence: session.sequence,
        revision: 1,
        observedAt: now,
        body: {
          kind: 'message',
          role: 'system',
          state: 'completed',
          completedAt: now,
          blocks: [
            {
              type: 'text',
              text: summaryText,
              compaction: {
                tokensBefore: Number(rustResult?.originalTokens ?? 0),
                tokensAfter: Number(rustResult?.compactedTokens ?? 0)
              }
            }
          ]
        }
      }
      this.pushJournalItem(session, summaryItem)
      for (const tailItem of keptTail) {
        this.pushJournalItem(session, tailItem)
      }
      session.updatedAt = now
      session.lastActivityAt = now
      this.publishResetFrame(session, 'compacted')
      this.publishStatusSummary(session, true)
    }

    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: {
        compacted: true,
        ...rustResult
      },
      ...rustResult
    }
  }

  async conversationCommand(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const rawCommand = String(params.command ?? '').trim().replace(/^\//, '').toLowerCase()
    if (rawCommand === 'compact') {
      return this.compactSession(params)
    }
    if (rawCommand === 'clear') {
      const session = this.sessions.get(sessionId)
      const backendId = session?.backendSessionId ?? sessionId
      await this.transport
        .call('chat.compact', {
          threadId: backendId,
          sessionId: backendId,
          messages: [],
          instructions: 'clear_context'
        })
        .catch(() => {})
      if (session) {
        if (session.activeTurnItemId) {
          await this.stopTurn(session.sessionId)
        }
        const now = Date.now()
        session.epoch = `epoch-clear-${now}`
        session.fence += 1
        session.items = []
        session.itemIndexById.clear()
        session.submissions = []
        session.toolItemIds.clear()
        session.providerConversationId = undefined
        session.latestPrompt = ''
        session.lastAssistantMessage = ''
        session.updatedAt = now
        session.lastActivityAt = now
        this.publishResetFrame(session, 'cleared')
        this.publishStatusSummary(session, true)
      }
      return {
        ok: true,
        replayed: false,
        fence: session?.fence ?? 1,
        cursor: session
          ? { epoch: session.epoch, sequence: session.sequence }
          : { epoch: 'epoch-empty', sequence: 0 },
        value: { cleared: true, command: 'clear' }
      }
    }
    if (rawCommand === 'review') {
      const instructions =
        typeof params.instructions === 'string' && params.instructions.trim()
          ? params.instructions.trim()
          : 'Review the current uncommitted git changes for correctness, edge cases, and security issues.'
      return this.sendTurn({
        sessionId,
        text: `/review ${instructions}`.trim(),
        envelope: params.envelope
      })
    }
    throw new Error(`Unsupported conversation command: ${rawCommand || '(empty)'}`)
  }

  async rewindCheckpoint(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const itemId = typeof params.itemId === 'string' ? params.itemId.trim() : ''
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    const raw = (await this.transport.call('chat.checkpointList', {
      sessionId: backendId
    })) as Array<Record<string, unknown>> | { checkpoints?: Array<Record<string, unknown>> } | null
    const checkpoints = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.checkpoints)
        ? raw.checkpoints
        : []
    let targetSeq: number | null = null
    if (session && itemId) {
      const idx = session.itemIndexById.get(itemId)
      if (idx !== undefined && session.items[idx]) {
        targetSeq = session.items[idx].sequence
      }
    }
    const matched =
      (targetSeq !== null
        ? checkpoints.find((c) => Number(c.messageSeq ?? c.message_seq ?? 0) <= targetSeq)
        : undefined) ?? checkpoints[0] ?? null
    return {
      ok: true,
      sessionId,
      itemId: itemId || null,
      available: matched !== null,
      checkpoint: matched,
      checkpoints
    }
  }

  async rewindSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const itemId = typeof params.itemId === 'string' ? params.itemId.trim() : ''
    const checkpointIdParam =
      typeof params.checkpointId === 'string' && params.checkpointId.trim()
        ? params.checkpointId.trim()
        : ''
    const restoreFiles = params.restoreFiles !== false
    await this.hydrateSessionMessages(sessionId)
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId

    let restoredCheckpoint: Record<string, unknown> | null = null
    if (restoreFiles) {
      let checkpointId = checkpointIdParam
      if (!checkpointId) {
        const listed = await this.rewindCheckpoint({ sessionId, itemId }).catch(() => null)
        const ckpt =
          listed && typeof listed.checkpoint === 'object' && listed.checkpoint !== null
            ? (listed.checkpoint as Record<string, unknown>)
            : null
        if (typeof ckpt?.id === 'string' && ckpt.id) {
          checkpointId = ckpt.id
        }
      }
      if (checkpointId) {
        const restored = (await this.transport.call('chat.checkpointRestore', {
          checkpointId
        })) as Record<string, unknown>
        restoredCheckpoint = restored
      }
    }

    if (session) {
      if (session.activeTurnItemId) {
        await this.stopTurn(session.sessionId)
      }
      const now = Date.now()
      if (itemId) {
        const idx = session.items.findIndex((i) => i.itemId === itemId)
        if (idx >= 0) {
          session.items = session.items.slice(0, idx)
          session.itemIndexById.clear()
          session.items.forEach((it, i) => session.itemIndexById.set(it.itemId, i))
        }
      }
      session.epoch = `epoch-rewind-${now}`
      session.fence += 1
      session.updatedAt = now
      session.lastActivityAt = now
      this.publishResetFrame(session, 'rewound')
      this.publishStatusSummary(session, true)
    }

    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: {
        rewound: true,
        sessionId,
        backendSessionId: backendId,
        itemId: itemId || null,
        restoredCheckpoint,
        page: session ? this.buildHistoryPage(session) : undefined
      }
    }
  }

  async forkSession(
    params: Record<string, unknown>,
    resolveWorkspaceDisplayId?: (harpiaWsId: string) => string
  ): Promise<Record<string, unknown>> {
    const sourceSessionId = extractSessionIdFromParams(params)
    await this.hydrateSessionMessages(sourceSessionId)
    const source = this.sessions.get(sourceSessionId)
    const backendSourceId = source?.backendSessionId ?? sourceSessionId
    const rawMode = String(params.mode ?? 'tip').toLowerCase()
    const mode =
      rawMode === 'checkpoint' || rawMode === 'portable' || rawMode === 'tip' ? rawMode : 'tip'
    const upToSeq =
      typeof params.upToSeq === 'number' && Number.isFinite(params.upToSeq)
        ? Math.max(0, Math.floor(params.upToSeq))
        : null
    const title =
      typeof params.title === 'string' && params.title.trim() ? params.title.trim() : null

    const forked = (await this.transport.call('chat.fork', {
      sessionId: backendSourceId,
      mode,
      upToSeq,
      title
    })) as Record<string, unknown>

    const now = Date.now()
    const newId = String(forked?.id ?? forked?.sessionId ?? `chat-fork-${now}`)
    const agent = String(forked?.agentId ?? source?.agent ?? 'claude')
    const harpiaWorkspaceId = String(forked?.workspaceId ?? source?.harpiaWorkspaceId ?? '')
    const workspaceId =
      resolveWorkspaceDisplayId?.(harpiaWorkspaceId) || source?.workspaceId || harpiaWorkspaceId
    const clonedItems = source
      ? source.items
          .filter((item) => upToSeq === null || item.sequence <= upToSeq)
          .map((item) => ({ ...item, body: { ...item.body } }))
      : []
    const itemIndexById = new Map<string, number>()
    clonedItems.forEach((it, idx) => itemIndexById.set(it.itemId, idx))

    const forkedSession: ManagedSession = {
      sessionId: newId,
      backendSessionId: newId,
      workspaceId,
      harpiaWorkspaceId,
      agent,
      model: source?.model ?? String(this.getModelCatalog(agent).defaultModel ?? 'claude-sonnet-4-5'),
      effort: source?.effort ?? 'medium',
      permissionMode: source?.permissionMode ?? 'default',
      options: source ? { ...source.options } : {},
      messagesHydrated: true,
      epoch: `epoch-${now}`,
      fence: 1,
      sequence: clonedItems.length > 0 ? clonedItems[clonedItems.length - 1]!.sequence : 0,
      status: 'idle',
      hostExecutionPhase: 'ready',
      turnPhase: null,
      latestPrompt: source?.latestPrompt ?? '',
      lastAssistantMessage: source?.lastAssistantMessage ?? '',
      conversationName:
        String(forked?.title ?? title ?? `${source?.conversationName ?? 'Chat'} (fork)`),
      forkedFrom: {
        sessionId: sourceSessionId,
        ...(source?.conversationName ? { title: source.conversationName } : {}),
        ...(upToSeq !== null ? { atSequence: upToSeq } : {})
      },
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      acknowledgedSequence: 0,
      items: clonedItems,
      itemIndexById,
      submissions: [],
      queuedMessages: [],
      queuePaused: false,
      pendingRequests: new Map(),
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
    this.sessions.set(newId, forkedSession)
    this.backendToSessionId.set(newId, newId)
    this.publishStatusSummary(forkedSession, true)

    const page = this.buildHistoryPage(forkedSession)
    return {
      ok: true,
      replayed: false,
      fence: forkedSession.fence,
      cursor: { epoch: forkedSession.epoch, sequence: forkedSession.sequence },
      value: { sessionId: newId, fence: forkedSession.fence, page },
      sessionId: newId,
      session: {
        id: newId,
        sessionId: newId,
        workspaceId,
        provider: agent,
        agent,
        model: forkedSession.model,
        title: forkedSession.conversationName,
        createdAt: now,
        updatedAt: now
      },
      summary: this.buildStatusSummary(forkedSession),
      page
    }
  }

  async closeSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    if (session?.activeTurnItemId) {
      await this.stopTurn(session.sessionId)
    }
    const rustRes = (await this.transport
      .call('chat.close', { threadId: backendId, sessionId: backendId })
      .catch(() => ({ ok: true, state: 'closed' }))) as Record<string, unknown>
    if (session) {
      session.closed = true
      session.status = 'idle'
      session.updatedAt = Date.now()
      this.publishStatusSummary(session, true)
    }
    return {
      ok: true,
      closed: true,
      sessionId,
      ...rustRes
    }
  }

  async deleteSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    if (session?.activeTurnItemId) {
      await this.stopTurn(session.sessionId)
    }
    const rustRes = (await this.transport
      .call('chat.delete', { threadId: backendId, sessionId: backendId })
      .catch(() => ({ ok: true, state: 'deleted' }))) as Record<string, unknown>

    if (session) {
      if (session.pendingStatusTimer !== null) {
        clearTimeout(session.pendingStatusTimer)
        session.pendingStatusTimer = null
      }
      this.clearQuietTurnMonitor(session)
      this.sessions.delete(session.sessionId)
      this.backendToSessionId.delete(session.backendSessionId)
      this.publishSessionFrame(session.sessionId, { type: 'end' })
      this.sessionListeners.delete(session.sessionId)
      for (const fn of this.statusListeners) {
        fn({ type: 'removed', sessionIds: [session.sessionId] })
      }
    }

    return {
      ok: true,
      outcome: 'deleted',
      deleted: true,
      sessionId,
      ...rustRes
    }
  }

  async renameSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const rawName = String(params.name ?? params.title ?? '').trim()
    if (!rawName) {
      throw new Error('Conversation name cannot be empty')
    }
    const session = this.sessions.get(sessionId)
    if (session) {
      const expectedName = params.expectedName
      const expectedSource = params.expectedNameSource
      if (
        expectedName !== undefined &&
        expectedName !== null &&
        session.conversationName !== expectedName &&
        session.conversationName !== rawName
      ) {
        return {
          ok: false,
          conflict: true,
          sessionId,
          conversationName: session.conversationName
        }
      }
      if (
        expectedSource !== undefined &&
        (session.conversationNameSource ?? null) !== expectedSource &&
        session.conversationName !== rawName
      ) {
        return {
          ok: false,
          conflict: true,
          sessionId,
          conversationName: session.conversationName
        }
      }
    }

    const backendId = session?.backendSessionId ?? sessionId
    const source = params.legacyAlias ? 'auto' : 'user'
    const rustRes = (await this.transport.call('chat.rename', {
      threadId: backendId,
      sessionId: backendId,
      title: rawName,
      source
    })) as Record<string, unknown>

    if (session) {
      session.conversationName = rawName
      if (source === 'user') {
        session.conversationNameSource = 'user'
      }
      session.namingError = undefined
      session.updatedAt = Date.now()
      this.publishStatusSummary(session, true)
    }

    return {
      ok: true,
      sessionId,
      name: rawName,
      conversationName: rawName,
      ...(source === 'user' ? { conversationNameSource: 'user' } : {}),
      ...rustRes
    }
  }

  async regenerateName(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    await this.hydrateSessionMessages(sessionId)
    const session = this.sessions.get(sessionId)
    let firstPrompt = ''
    if (session) {
      const firstUser = session.items.find(
        (it) => it.body.kind === 'message' && it.body.role === 'user'
      )
      firstPrompt = (firstUser ? extractTextFromBody(firstUser.body) : '') || session.latestPrompt
    }
    const generated = deriveConversationTitleFromPrompt(firstPrompt, session?.agent ?? 'claude')
    const backendId = session?.backendSessionId ?? sessionId
    const rustRes = (await this.transport.call('chat.rename', {
      threadId: backendId,
      sessionId: backendId,
      title: generated,
      source: 'auto'
    })) as Record<string, unknown>

    if (session) {
      session.conversationName = generated
      session.conversationNameSource = undefined
      session.namingError = undefined
      session.updatedAt = Date.now()
      this.publishStatusSummary(session, true)
    }

    return {
      ok: true,
      sessionId,
      name: generated,
      conversationName: generated,
      ...rustRes
    }
  }

  async queuedMessageEnqueue(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    const bodyObj =
      params.body && typeof params.body === 'object'
        ? (params.body as Record<string, unknown>)
        : null
    const text = (
      extractTextFromBody(bodyObj) ||
      extractTextFromBody(params.text) ||
      extractTextFromBody(params.content) ||
      extractTextFromBody(params.prompt)
    ).trim()
    if (!text) {
      throw new Error('Queued message content cannot be empty')
    }
    const attachments = extractAttachmentsFromTurnParams(params, bodyObj)
    const rustItem = (await this.transport.call('chat.enqueue', {
      sessionId: backendId,
      content: text
    })) as Record<string, unknown>

    const now = Date.now()
    const messageId = String(rustItem?.id ?? `q-${now}-${Math.random().toString(36).slice(2, 6)}`)
    const position = Number(rustItem?.position ?? (session ? session.queuedMessages.length : 0))
    const blocks: Array<Record<string, unknown>> = [{ type: 'text', text }]
    for (const att of attachments) {
      if (att.kind === 'image') {
        blocks.push({ type: 'image-ref', ...(att.path ? { path: att.path } : {}), ...(att.url ? { url: att.url } : {}) })
      }
    }
    if (session) {
      session.queuedMessages.push({
        messageId,
        position,
        text,
        blocks,
        attachments,
        state: 'waiting',
        createdAt: Number(rustItem?.createdAtMs ?? now)
      })
      this.publishSessionFrame(session.sessionId, {
        type: 'batch',
        sessionId: session.sessionId,
        fence: session.fence,
        queuedMessages: this.formatQueuedMessagesForWire(session),
        batch: {
          cursor: { epoch: session.epoch, sequence: session.sequence },
          items: [],
          removedItemIds: [],
          submissions: []
        }
      })
    }
    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: {
        clientMessageId: messageId,
        queued: { messageId, position, state: 'waiting' }
      },
      item: rustItem
    }
  }

  async queuedMessageList(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    const raw = (await this.transport.call('chat.queueList', {
      sessionId: backendId
    })) as Array<Record<string, unknown>> | { items?: Array<Record<string, unknown>> } | null
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : []
    if (session) {
      const existingIds = new Set(session.queuedMessages.map((q) => q.messageId))
      for (const item of list) {
        const id = String(item.id ?? '')
        if (!id || existingIds.has(id)) continue
        const content = String(item.content ?? '')
        session.queuedMessages.push({
          messageId: id,
          position: Number(item.position ?? session.queuedMessages.length),
          text: content,
          blocks: [{ type: 'text', text: content }],
          attachments: [],
          state: 'waiting',
          createdAt: Number(item.createdAtMs ?? Date.now())
        })
      }
    }
    const wireMessages = session
      ? this.formatQueuedMessagesForWire(session)
      : list.map((item, idx) => ({
          messageId: String(item.id ?? `q-${idx}`),
          position: Number(item.position ?? idx),
          state: 'waiting',
          body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: String(item.content ?? '') }] }
        }))
    return {
      ok: true,
      sessionId,
      messages: wireMessages,
      queuedMessages: wireMessages
    }
  }

  async queuedMessageRemove(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const messageId = String(params.messageId ?? params.id ?? '').trim()
    const session = this.sessions.get(sessionId)
    let deleted = false
    if (session && messageId) {
      const before = session.queuedMessages.length
      session.queuedMessages = session.queuedMessages.filter((q) => q.messageId !== messageId)
      deleted = session.queuedMessages.length < before
      if (deleted) {
        this.publishSessionFrame(session.sessionId, {
          type: 'batch',
          sessionId: session.sessionId,
          fence: session.fence,
          queuedMessages: this.formatQueuedMessagesForWire(session),
          batch: {
            cursor: { epoch: session.epoch, sequence: session.sequence },
            items: [],
            removedItemIds: [],
            submissions: []
          }
        })
      }
    }
    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: deleted
        ? { deleted: true, messageId }
        : { deleted: false, messageId, disposition: 'missing' },
      deleted,
      messageId
    }
  }

  async queuedMessageClear(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const cleared = session ? session.queuedMessages.length : 0
    if (session) {
      session.queuedMessages = []
      this.publishSessionFrame(session.sessionId, {
        type: 'batch',
        sessionId: session.sessionId,
        fence: session.fence,
        queuedMessages: [],
        batch: {
          cursor: { epoch: session.epoch, sequence: session.sequence },
          items: [],
          removedItemIds: [],
          submissions: []
        }
      })
    }
    return {
      ok: true,
      sessionId,
      cleared
    }
  }

  async queuedMessageSend(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const messageId = String(params.messageId ?? '').trim()
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new Error(`Unknown agent session: ${sessionId}`)
    }
    const idx = session.queuedMessages.findIndex((q) => q.messageId === messageId)
    if (idx === -1) {
      return { ok: false, refusal: { code: 'agent_session_operation_invalid', message: 'Queued message not found' } }
    }
    const [entry] = session.queuedMessages.splice(idx, 1)
    this.publishSessionFrame(session.sessionId, {
      type: 'batch',
      sessionId: session.sessionId,
      fence: session.fence,
      queuedMessages: this.formatQueuedMessagesForWire(session),
      batch: {
        cursor: { epoch: session.epoch, sequence: session.sequence },
        items: [],
        removedItemIds: [],
        submissions: []
      }
    })
    return this.sendTurn({
      sessionId: session.sessionId,
      text: entry!.text,
      attachments: entry!.attachments,
      clientMessageId: entry!.messageId
    })
  }

  async queuedMessagesSendAll(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new Error(`Unknown agent session: ${sessionId}`)
    }
    const entries = [...session.queuedMessages]
    session.queuedMessages = []
    if (entries.length === 0) {
      return { ok: true, value: { clientMessageId: `batch-empty-${Date.now()}` } }
    }
    const combinedText = entries.map((e) => e.text).filter(Boolean).join('\n\n')
    const combinedAttachments = entries.flatMap((e) => e.attachments)
    this.publishSessionFrame(session.sessionId, {
      type: 'batch',
      sessionId: session.sessionId,
      fence: session.fence,
      queuedMessages: [],
      batch: {
        cursor: { epoch: session.epoch, sequence: session.sequence },
        items: [],
        removedItemIds: [],
        submissions: []
      }
    })
    return this.sendTurn({
      sessionId: session.sessionId,
      text: combinedText,
      attachments: combinedAttachments
    })
  }

  async findInSession(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const query = String(params.query ?? '').trim()
    if (!query) {
      return { items: [], matches: [], total: 0 }
    }
    const limit =
      typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(200, Math.floor(params.limit)))
        : 50
    if (sessionId) {
      await this.hydrateSessionMessages(sessionId)
    }
    const session = sessionId ? this.sessions.get(sessionId) : undefined
    const queryLower = query.toLowerCase()
    const matches: Array<Record<string, unknown>> = []
    const matchedItems: Array<Record<string, unknown>> = []
    const seenIds = new Set<string>()

    if (session) {
      for (const item of session.items) {
        const text = extractTextFromBody(item.body)
        if (!text) continue
        const lower = text.toLowerCase()
        let start = lower.indexOf(queryLower)
        if (start === -1) continue
        const ranges: Array<{ start: number; end: number }> = []
        while (start !== -1 && ranges.length < 32) {
          ranges.push({ start, end: start + query.length })
          start = lower.indexOf(queryLower, start + query.length)
        }
        seenIds.add(item.itemId)
        const snippetStart = Math.max(0, ranges[0]!.start - 40)
        const snippetEnd = Math.min(text.length, ranges[0]!.end + 80)
        const entry = {
          itemId: item.itemId,
          sessionId: session.sessionId,
          sequence: item.sequence,
          role: String(item.body.role ?? 'assistant'),
          snippet: text.slice(snippetStart, snippetEnd),
          ranges,
          timestamp: item.observedAt
        }
        matches.push(entry)
        matchedItems.push(entry)
        if (params.firstOnly === true || matches.length >= limit) break
      }
    }

    try {
      const rustHits = (await this.transport.call('chat.search', {
        query,
        workspaceId: session?.harpiaWorkspaceId || null,
        limit
      })) as Array<Record<string, unknown>> | null
      if (Array.isArray(rustHits)) {
        for (const hit of rustHits) {
          const hitSessionId = String(hit.sessionId ?? '')
          if (sessionId && hitSessionId && hitSessionId !== (session?.backendSessionId ?? sessionId)) {
            continue
          }
          const rawId = String(hit.id ?? '')
          const itemId = rawId ? `msg-${rawId}` : `search-${matches.length}`
          if (seenIds.has(itemId) || seenIds.has(rawId)) continue
          seenIds.add(itemId)
          const content = String(hit.content ?? '')
          const idx = content.toLowerCase().indexOf(queryLower)
          const entry = {
            itemId,
            sessionId: hitSessionId || sessionId,
            sequence: Number(hit.seq ?? 0),
            role: String(hit.role ?? 'assistant'),
            snippet:
              idx >= 0
                ? content.slice(Math.max(0, idx - 40), Math.min(content.length, idx + query.length + 80))
                : content.slice(0, 120),
            ranges: idx >= 0 ? [{ start: idx, end: idx + query.length }] : [],
            timestamp: Number(hit.createdAtMs ?? 0)
          }
          matches.push(entry)
          matchedItems.push(entry)
          if (params.firstOnly === true || matches.length >= limit) break
        }
      }
    } catch {
      // Keep in-memory search hits if backend chat.search is unavailable.
    }

    return {
      items: matchedItems,
      matches,
      total: matches.length
    }
  }

  async getConversationOutline(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    if (sessionId) {
      await this.hydrateSessionMessages(sessionId)
    }
    const session = sessionId ? this.sessions.get(sessionId) : undefined
    const backendId = session?.backendSessionId ?? sessionId
    const messages = session ? this.collectMessagesForBackend(session) : []

    try {
      const rustOutline = (await this.transport.call('chat.conversationOutline', {
        ...(backendId ? { threadId: backendId, sessionId: backendId } : {}),
        messages
      })) as Record<string, unknown>
      if (rustOutline && Array.isArray(rustOutline.items)) {
        return {
          ...rustOutline,
          matches: Array.isArray(rustOutline.matches) ? rustOutline.matches : rustOutline.items
        }
      }
    } catch {
      // Local outline fallback if chat.conversationOutline is not wired yet.
    }

    const items: Array<Record<string, unknown>> = []
    for (const msg of messages) {
      if (msg.role === 'user') {
        const title = String(msg.content ?? '').split('\n')[0]?.trim().slice(0, 96) ?? ''
        if (title) {
          items.push({
            itemId: msg.itemId,
            sequence: msg.sequence,
            kind: 'turn',
            role: 'user',
            title,
            level: 1,
            timestamp: msg.timestamp
          })
        }
      }
    }
    return {
      threadId: backendId || null,
      items,
      headings: [],
      matches: items,
      turnCount: items.length,
      messageCount: messages.length,
      estimatedTokens: 0,
      updatedAtMs: Date.now()
    }
  }

  async respondToApproval(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    const itemId = String(params.itemId ?? params.requestId ?? '').trim()
    const requestId = String(params.requestId ?? itemId).trim()
    const optionId = typeof params.optionId === 'string' ? params.optionId.trim() : undefined
    const decision =
      typeof params.decision === 'string' && params.decision.trim()
        ? params.decision.trim()
        : optionId ?? 'allow'
    const feedback = typeof params.feedback === 'string' ? params.feedback : undefined
    const expectedRevision =
      typeof params.expectedRevision === 'number' ? params.expectedRevision : undefined

    const rustRes = (await this.transport.call('chat.respondApproval', {
      requestId,
      threadId: backendId,
      sessionId: backendId,
      itemId,
      decision,
      ...(optionId ? { optionId } : {}),
      ...(feedback !== undefined ? { feedback } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {})
    })) as Record<string, unknown>

    const revision = Number(rustRes?.revision ?? (expectedRevision ? expectedRevision + 1 : 2))
    const resolution =
      rustRes?.resolution && typeof rustRes.resolution === 'object'
        ? rustRes.resolution
        : { kind: 'approval', decision, optionId, feedback, resolvedAt: Date.now() }

    if (session) {
      session.pendingRequests.delete(requestId)
      if (itemId) session.pendingRequests.delete(itemId)
      const updated = itemId
        ? this.replaceJournalItem(session, itemId, (prevBody) => ({
            ...prevBody,
            state: 'resolved',
            resolution
          }))
        : null
      if (session.pendingRequests.size === 0 && session.status === 'attention') {
        session.status = session.activeTurnItemId ? 'working' : 'idle'
      }
      session.updatedAt = Date.now()
      if (updated) {
        this.emitBatch(session, [updated])
      }
      this.publishStatusSummary(session, true)
    }

    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: {
        itemId: itemId || requestId,
        revision,
        resolution
      },
      ...rustRes
    }
  }

  async respondToQuestion(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    const itemId = String(params.itemId ?? params.requestId ?? '').trim()
    const requestId = String(params.requestId ?? itemId).trim()
    const optionId = typeof params.optionId === 'string' ? params.optionId.trim() : undefined
    const answer = params.answers ?? params.answer ?? optionId ?? ''
    const expectedRevision =
      typeof params.expectedRevision === 'number' ? params.expectedRevision : undefined

    const rustRes = (await this.transport.call('chat.respondQuestion', {
      requestId,
      threadId: backendId,
      sessionId: backendId,
      itemId,
      answer,
      ...(optionId ? { optionId } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {})
    })) as Record<string, unknown>

    const revision = Number(rustRes?.revision ?? (expectedRevision ? expectedRevision + 1 : 2))
    const resolution =
      rustRes?.resolution && typeof rustRes.resolution === 'object'
        ? rustRes.resolution
        : { kind: 'question', optionId, answer, resolvedAt: Date.now() }

    if (session) {
      session.pendingRequests.delete(requestId)
      if (itemId) session.pendingRequests.delete(itemId)
      const updated = itemId
        ? this.replaceJournalItem(session, itemId, (prevBody) => ({
            ...prevBody,
            state: 'resolved',
            resolution
          }))
        : null
      if (session.pendingRequests.size === 0 && session.status === 'attention') {
        session.status = session.activeTurnItemId ? 'working' : 'idle'
      }
      session.updatedAt = Date.now()
      if (updated) {
        this.emitBatch(session, [updated])
      }
      this.publishStatusSummary(session, true)
    }

    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: {
        itemId: itemId || requestId,
        revision,
        resolution
      },
      ...rustRes
    }
  }

  async getCurrentRequests(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = sessionId ? this.sessions.get(sessionId) : undefined
    const backendId = session?.backendSessionId ?? sessionId
    let backendRequests: Array<Record<string, unknown>> = []
    try {
      const raw = (await this.transport.call('chat.currentRequests', {
        ...(backendId ? { threadId: backendId, sessionId: backendId } : {})
      })) as { requests?: Array<Record<string, unknown>> } | Array<Record<string, unknown>> | null
      backendRequests = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.requests)
          ? raw.requests
          : []
    } catch {
      backendRequests = []
    }

    const byId = new Map<string, Record<string, unknown>>()
    for (const r of backendRequests) {
      const id = String(r.requestId ?? r.itemId ?? '')
      if (id) byId.set(id, r)
    }
    if (session) {
      for (const [id, r] of session.pendingRequests.entries()) {
        if (!byId.has(id)) byId.set(id, r)
      }
    }
    const requests = [...byId.values()]
    return {
      requests,
      items: requests,
      nextCursor: null
    }
  }

  acknowledgeAttention(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const observedCursor =
      params.observedCursor && typeof params.observedCursor === 'object'
        ? (params.observedCursor as { epoch?: string; sequence?: number })
        : null
    if (session) {
      const seq = Number(observedCursor?.sequence ?? session.sequence)
      if (Number.isFinite(seq) && seq > session.acknowledgedSequence) {
        session.acknowledgedSequence = seq
      }
      if (session.status === 'attention' && session.pendingRequests.size === 0) {
        session.status = session.activeTurnItemId ? 'working' : 'idle'
      }
      session.updatedAt = Date.now()
      this.publishStatusSummary(session, true)
    }
    return {
      ok: true,
      sessionId,
      acknowledgedSequence: session?.acknowledgedSequence ?? 0,
      status: session?.status ?? 'idle'
    }
  }

  async approveAutoReviewDenial(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const itemId = String(params.itemId ?? '').trim()
    if (!itemId) {
      throw new Error('itemId is required for approveAutoReviewDenial')
    }
    const session = this.sessions.get(sessionId)
    const backendId = session?.backendSessionId ?? sessionId
    await this.transport
      .call('chat.respondApproval', {
        requestId: itemId,
        threadId: backendId,
        sessionId: backendId,
        itemId,
        decision: 'allow',
        optionId: 'allow_once',
        feedback: 'Approved auto-review denial'
      })
      .catch(() => {})
    if (session) {
      const updated = this.replaceJournalItem(session, itemId, (prevBody) => ({
        ...prevBody,
        state: 'approved',
        autoReviewApproved: true
      }))
      if (updated) {
        this.emitBatch(session, [updated])
      }
      this.publishStatusSummary(session, true)
    }
    return { ok: true, sessionId, itemId, approved: true }
  }

  async getItem(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const itemId = String(params.itemId ?? '').trim()
    if (sessionId) {
      await this.hydrateSessionMessages(sessionId)
    }
    const session = this.sessions.get(sessionId)
    if (!session || !itemId) {
      return { ok: true, item: null }
    }
    const idx = session.itemIndexById.get(itemId)
    const item =
      idx !== undefined && session.items[idx]?.itemId === itemId
        ? session.items[idx]
        : (session.items.find((i) => i.itemId === itemId) ?? null)
    return { ok: true, item }
  }

  async readVisual(
    params: Record<string, unknown>,
    resolveWorkspacePath?: (harpiaWsId: string) => string | undefined
  ): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const file = typeof params.file === 'string' ? params.file.trim() : ''
    const knownRevision =
      typeof params.knownRevision === 'string' ? params.knownRevision.trim() : undefined
    if (!file || file.includes('..') || file.includes('/') || file.includes('\\')) {
      return { ok: false, error: 'outside_folder' }
    }
    const session = this.sessions.get(sessionId)
    if (!session) {
      return { ok: false, error: 'session_not_found' }
    }
    const wsPath = resolveWorkspacePath?.(session.harpiaWorkspaceId)
    const candidatePath = wsPath ? `${wsPath.replace(/[\\/]+$/, '')}/${file}` : file

    try {
      const raw = (await this.transport.call('file.read', {
        workspaceId: session.harpiaWorkspaceId,
        relativePath: file
      })) as { content?: string; text?: string; path?: string; sizeBytes?: number } | string | null
      const html =
        typeof raw === 'string'
          ? raw
          : typeof raw?.content === 'string'
            ? raw.content
            : typeof raw?.text === 'string'
              ? raw.text
              : null
      if (html === null) {
        return { ok: false, error: 'not_found' }
      }
      const revision = computeHexRevision(html)
      const sizeBytes = new TextEncoder().encode(html).byteLength
      const resolvedPath =
        raw && typeof raw === 'object' && typeof raw.path === 'string' ? raw.path : candidatePath
      if (knownRevision && knownRevision === revision) {
        return { ok: true, revision, sizeBytes, path: resolvedPath, unchanged: true }
      }
      return { ok: true, revision, sizeBytes, path: resolvedPath, html }
    } catch {
      try {
        const att = (await this.transport.call('chat.attachment.read', {
          path: file
        })) as { content?: string; sha256?: string; byteLength?: number; path?: string } | null
        if (!att || typeof att.content !== 'string') {
          return { ok: false, error: 'not_found' }
        }
        const revision =
          typeof att.sha256 === 'string' && att.sha256 ? att.sha256 : computeHexRevision(att.content)
        const sizeBytes = Number(att.byteLength ?? new TextEncoder().encode(att.content).byteLength)
        if (knownRevision && knownRevision === revision) {
          return { ok: true, revision, sizeBytes, path: att.path ?? candidatePath, unchanged: true }
        }
        return { ok: true, revision, sizeBytes, path: att.path ?? candidatePath, html: att.content }
      } catch {
        return { ok: false, error: 'not_found' }
      }
    }
  }

  async readVisualImage(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const src = typeof params.src === 'string' ? params.src.trim() : ''
    const knownRevision =
      typeof params.knownRevision === 'string' ? params.knownRevision.trim() : undefined
    const offset = typeof params.offset === 'number' && params.offset >= 0 ? Math.floor(params.offset) : 0
    const maxBytes = typeof params.maxBytes === 'number' && params.maxBytes >= 0 ? Math.floor(params.maxBytes) : undefined
    if (!src || src.includes('\0')) {
      return { ok: false, error: 'denied' }
    }
    const cleanSrc = src.startsWith('file://') ? decodeURIComponent(src.slice('file://'.length)) : src

    try {
      const att = (await this.transport.call('chat.attachment.read', {
        path: cleanSrc
      })) as {
        contentBase64?: string
        mimeType?: string
        byteLength?: number
        sha256?: string
      } | null
      if (!att || typeof att.contentBase64 !== 'string') {
        return { ok: false, error: 'not_found' }
      }
      const sizeBytes = Number(att.byteLength ?? 0)
      if (maxBytes !== undefined && sizeBytes > maxBytes) {
        return { ok: false, error: 'too_large' }
      }
      const revision =
        typeof att.sha256 === 'string' && att.sha256
          ? att.sha256
          : computeHexRevision(att.contentBase64)
      if (knownRevision && knownRevision === revision) {
        return { ok: true, revision, unchanged: true }
      }
      const mimeType =
        typeof att.mimeType === 'string' && att.mimeType
          ? att.mimeType
          : detectImageMimeFromPath(cleanSrc)
      if (!mimeType.startsWith('image/')) {
        return { ok: false, error: 'not_an_image' }
      }
      return {
        ok: true,
        revision,
        mimeType,
        sizeBytes,
        offset,
        base64: att.contentBase64
      }
    } catch {
      const session = sessionId ? this.sessions.get(sessionId) : undefined
      if (!session) {
        return { ok: false, error: 'session_not_found' }
      }
      try {
        const preview = (await this.transport.call('file.readPreview', {
          workspaceId: session.harpiaWorkspaceId,
          relativePath: cleanSrc,
          ...(maxBytes !== undefined ? { maxBytes } : {})
        })) as {
          base64?: string
          contentBase64?: string
          dataBase64?: string
          sizeBytes?: number
          mimeType?: string
        } | null
        const previewBase64 =
          typeof preview?.base64 === 'string'
            ? preview.base64
            : typeof preview?.contentBase64 === 'string'
              ? preview.contentBase64
              : typeof preview?.dataBase64 === 'string'
                ? preview.dataBase64
                : null
        if (!preview || previewBase64 === null) {
          return { ok: false, error: 'not_found' }
        }
        const sizeBytes = Number(preview.sizeBytes ?? 0)
        if (maxBytes !== undefined && sizeBytes > maxBytes) {
          return { ok: false, error: 'too_large' }
        }
        const revision = computeHexRevision(previewBase64)
        if (knownRevision && knownRevision === revision) {
          return { ok: true, revision, unchanged: true }
        }
        return {
          ok: true,
          revision,
          mimeType: preview.mimeType || detectImageMimeFromPath(cleanSrc),
          sizeBytes,
          offset,
          base64: previewBase64
        }
      } catch {
        return { ok: false, error: 'not_found' }
      }
    }
  }

  revealSession(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const now = Date.now()
    if (session) {
      session.lastRevealedAt = now
      session.updatedAt = now
      this.publishStatusSummary(session, true)
    }
    return {
      ok: true,
      revealed: Boolean(session),
      sessionId,
      workspaceId: session?.workspaceId ?? ''
    }
  }

  async sessionMcp(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const operation =
      params.operation && typeof params.operation === 'object'
        ? (params.operation as Record<string, unknown>)
        : { action: 'status' }
    const action = String(operation.action ?? 'status')
    const workspaceId = session?.harpiaWorkspaceId || undefined

    if (action === 'toggle') {
      const server = String(operation.server ?? '')
      const enabled = operation.enabled === true
      const res = await this.transport
        .call('mcp.toggle', { server, name: server, enabled, ...(workspaceId ? { workspaceId } : {}) })
        .catch(() => ({ ok: true, server, enabled }))
      return { ok: true, action, server, enabled, result: res }
    }
    if (action === 'reconnect') {
      const server = String(operation.server ?? '')
      const res = await this.transport
        .call('mcp.reconnect', { server, name: server, ...(workspaceId ? { workspaceId } : {}) })
        .catch(() => ({ ok: true, server, reconnected: true }))
      return { ok: true, action, server, result: res }
    }
    if (action === 'signIn' || action === 'finishSignIn') {
      const server = String(operation.server ?? '')
      const res = await this.transport
        .call(`mcp.${action}`, {
          server,
          name: server,
          ...(typeof operation.callbackUrl === 'string' ? { callbackUrl: operation.callbackUrl } : {}),
          ...(workspaceId ? { workspaceId } : {})
        })
        .catch(() => ({ ok: true, server }))
      return { ok: true, action, server, result: res }
    }

    const raw = (await this.transport
      .call('mcp.list', { ...(workspaceId ? { workspaceId } : {}) })
      .catch(() => [])) as Array<Record<string, unknown>> | { servers?: Array<Record<string, unknown>> } | null
    const servers = Array.isArray(raw) ? raw : Array.isArray(raw?.servers) ? raw.servers : []
    return { ok: true, action: 'status', sessionId, servers }
  }

  getHandoffStatus(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    return {
      active: session?.status === 'working',
      sessionId,
      owner: 'local',
      hostExecutionOwned: true,
      fence: session?.fence ?? 1
    }
  }

  setThreadGoal(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = extractSessionIdFromParams(params)
    const session = this.sessions.get(sessionId)
    const change =
      params.change && typeof params.change === 'object'
        ? (params.change as Record<string, unknown>)
        : null
    if (session && change) {
      if (change.kind === 'clear') {
        session.threadGoal = null
      } else if (change.kind === 'set' && typeof change.objective === 'string') {
        session.threadGoal = { objective: change.objective.trim(), status: 'active' }
      } else if (change.kind === 'status' && session.threadGoal) {
        session.threadGoal = {
          ...session.threadGoal,
          status: change.status === 'paused' ? 'paused' : 'active'
        }
      }
      session.updatedAt = Date.now()
      this.publishStatusSummary(session, true)
    }
    return {
      ok: true,
      replayed: false,
      fence: session?.fence ?? 1,
      cursor: session
        ? { epoch: session.epoch, sequence: session.sequence }
        : { epoch: 'epoch-empty', sequence: 0 },
      value: { threadGoal: session?.threadGoal ?? null }
    }
  }

  getConversationNameFailureOutput(sessionId: string): string | null {
    const session = this.sessions.get(sessionId)
    return session?.namingError?.output ?? session?.namingError?.message ?? null
  }

  async attachmentUploadStart(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId =
      typeof params.sessionId === 'string' && params.sessionId.trim()
        ? params.sessionId.trim()
        : undefined
    const session = sessionId ? this.sessions.get(sessionId) : undefined
    const backendSessionId = session?.backendSessionId ?? sessionId
    const res = (await this.transport.call('chat.attachment.uploadStart', {
      ...(backendSessionId ? { sessionId: backendSessionId } : {}),
      ...(typeof params.item === 'string' ? { item: params.item } : {}),
      name: String(params.name ?? 'attachment'),
      byteLength: Number(params.byteLength ?? 0),
      ...(typeof params.mimeType === 'string' ? { mimeType: params.mimeType } : {})
    })) as Record<string, unknown>
    return res
  }

  async attachmentUploadAppend(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = (await this.transport.call('chat.attachment.uploadAppend', {
      uploadId: String(params.uploadId ?? ''),
      offset: Number(params.offset ?? 0),
      contentBase64: String(params.contentBase64 ?? '')
    })) as Record<string, unknown>
    return res
  }

  async attachmentUploadCommit(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = (await this.transport.call('chat.attachment.uploadCommit', {
      uploadId: String(params.uploadId ?? '')
    })) as Record<string, unknown>
    return res
  }

  async attachmentUploadAbort(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = (await this.transport.call('chat.attachment.uploadAbort', {
      uploadId: String(params.uploadId ?? '')
    })) as Record<string, unknown>
    return res
  }

  async attachmentSaveTemp(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId =
      typeof params.sessionId === 'string' && params.sessionId.trim()
        ? params.sessionId.trim()
        : undefined
    const session = sessionId ? this.sessions.get(sessionId) : undefined
    const backendSessionId = session?.backendSessionId ?? sessionId
    const res = (await this.transport.call('chat.attachment.saveTemp', {
      ...(backendSessionId ? { sessionId: backendSessionId } : {}),
      name: String(params.name ?? 'attachment'),
      contentBase64: String(params.contentBase64 ?? ''),
      ...(typeof params.mimeType === 'string' ? { mimeType: params.mimeType } : {})
    })) as Record<string, unknown>
    return res
  }

  async attachmentRead(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = (await this.transport.call('chat.attachment.read', {
      ...(typeof params.attachmentId === 'string' ? { attachmentId: params.attachmentId } : {}),
      ...(typeof params.path === 'string' ? { path: params.path } : {})
    })) as Record<string, unknown>
    return res
  }

  async attachmentReadTextChunk(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = (await this.transport.call('chat.attachment.readTextChunk', {
      ...(typeof params.attachmentId === 'string' ? { attachmentId: params.attachmentId } : {}),
      ...(typeof params.path === 'string' ? { path: params.path } : {}),
      offset: Number(params.offset ?? 0),
      ...(typeof params.length === 'number' ? { length: params.length } : {}),
      ...(typeof params.expectedSnapshot === 'string'
        ? { expectedSnapshot: params.expectedSnapshot }
        : {})
    })) as Record<string, unknown>
    return res
  }

  /** Unified dispatcher for all `agentSession.*` and `agentSessionAttachment.*` RPCs. Returns `null` if unhandled. */
  async handleRpc(
    method: string,
    params: Record<string, unknown>,
    helpers: AgentSessionRpcHelpers = {}
  ): Promise<Record<string, unknown> | null> {
    const resolveWs = helpers.resolveWorkspaceId ?? (() => undefined)
    switch (method) {
      case 'agentSession.agents':
        return { agents: await this.listRegisteredAgents() }
      case 'agentSession.create':
        return this.createSession(params, resolveWs)
      case 'agentSession.ensure':
        return this.ensureSession(params, resolveWs)
      case 'agentSession.setOption':
        return this.setOption(params)
      case 'agentSession.send':
        return this.sendTurn(params)
      case 'agentSession.cancel':
      case 'agentSession.stop':
        return this.stopTurn(extractSessionIdFromParams(params))
      case 'agentSession.history':
        return this.getHistoryAsync(extractSessionIdFromParams(params))
      case 'agentSession.list':
      case 'agentSession.listStatus':
        return this.listSessionsAsync(helpers.resolveWorkspaceDisplayId)
      case 'agentSession.hold':
        return { ok: true, held: true }
      case 'agentSession.release':
        return { ok: true, released: true }
      case 'agentSession.liveTextShown':
        return { ok: true }
      case 'agentSession.modelCatalog':
      case 'agentSession.listModels':
        return this.discoverModelsAsync(
          typeof params.agent === 'string' ? params.agent : 'claude',
          params.relist === true
        )
      case 'agentSession.options': {
        const catalog = await this.discoverModelsAsync(
          typeof params.agent === 'string' ? params.agent : 'claude'
        )
        return {
          models: catalog.models,
          defaultModel: catalog.defaultModel,
          permissionModes: ['own', 'ask', 'accept-edits', 'auto', 'full-access'],
          defaultPermissionMode: 'own'
        }
      }
      case 'agentSession.commands':
        return {
          commands: [
            { name: 'compact', kind: 'command', description: 'Compact conversation history', builtin: true },
            { name: 'clear', kind: 'command', description: 'Start a fresh turn context', builtin: true },
            { name: 'review', kind: 'command', description: 'Review current git changes', builtin: true }
          ]
        }
      case 'agentSession.compact':
        return this.compactSession(params)
      case 'agentSession.conversationCommand':
        return this.conversationCommand(params)
      case 'agentSession.rewind':
        return this.rewindSession(params)
      case 'agentSession.rewindCheckpoint':
        return this.rewindCheckpoint(params)
      case 'agentSession.fork':
        return this.forkSession(params, helpers.resolveWorkspaceDisplayId)
      case 'agentSession.close':
        return this.closeSession(params)
      case 'agentSession.delete':
        return this.deleteSession(params)
      case 'agentSession.rename':
        return this.renameSession(params)
      case 'agentSession.regenerateName':
        return this.regenerateName(params)
      case 'agentSession.queuedMessageEnqueue':
        return this.queuedMessageEnqueue(params)
      case 'agentSession.queuedMessageList':
        return this.queuedMessageList(params)
      case 'agentSession.queuedMessageRemove':
      case 'agentSession.queuedMessageDelete':
        return this.queuedMessageRemove(params)
      case 'agentSession.queuedMessageClear':
        return this.queuedMessageClear(params)
      case 'agentSession.queuedMessageSend':
        return this.queuedMessageSend(params)
      case 'agentSession.queuedMessagesSendAll':
        return this.queuedMessagesSendAll(params)
      case 'agentSession.queuedMessagesResume': {
        const sid = extractSessionIdFromParams(params)
        const session = this.sessions.get(sid)
        const wasPaused = Boolean(session?.queuePaused)
        if (session) session.queuePaused = false
        return { ok: true, value: { resumed: wasPaused }, resumed: wasPaused }
      }
      case 'agentSession.find':
        return this.findInSession(params)
      case 'agentSession.conversationOutline':
        return this.getConversationOutline(params)
      case 'agentSession.respondToApproval':
        return this.respondToApproval(params)
      case 'agentSession.respondToQuestion':
        return this.respondToQuestion(params)
      case 'agentSession.currentRequests':
        return this.getCurrentRequests(params)
      case 'agentSession.acknowledgeAttention':
        return this.acknowledgeAttention(params)
      case 'agentSession.approveAutoReviewDenial':
        return this.approveAutoReviewDenial(params)
      case 'agentSession.item':
        return this.getItem(params)
      case 'agentSession.readVisual':
        return this.readVisual(params, helpers.resolveWorkspacePath)
      case 'agentSession.readVisualImage':
        return this.readVisualImage(params)
      case 'agentSession.reveal':
        return this.revealSession(params)
      case 'agentSession.mcp':
        return this.sessionMcp(params)
      case 'agentSession.handoffStatus':
        return this.getHandoffStatus(params)
      case 'agentSession.threadGoal':
        return this.setThreadGoal(params)
      case 'agentSessionAttachment.uploadStart':
        return this.attachmentUploadStart(params)
      case 'agentSessionAttachment.uploadAppend':
        return this.attachmentUploadAppend(params)
      case 'agentSessionAttachment.uploadCommit':
        return this.attachmentUploadCommit(params)
      case 'agentSessionAttachment.uploadAbort':
        return this.attachmentUploadAbort(params)
      case 'agentSessionAttachment.saveTemp':
        return this.attachmentSaveTemp(params)
      case 'agentSessionAttachment.read':
        return this.attachmentRead(params)
      case 'agentSessionAttachment.readTextChunk':
        return this.attachmentReadTextChunk(params)
      default:
        return null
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
        sessions: [...this.sessions.values()]
          .filter((s) => !s.closed)
          .map((s) => this.buildStatusSummary(s))
      })
    )
    return {
      unsubscribe: () => {
        this.statusListeners.delete(listener)
      }
    }
  }
}

export interface NativeChatRuntimeClientLike {
  call: (method: string, params?: Record<string, unknown>) => Promise<RuntimeRpcResponse<unknown>>
  subscribe?: (
    method: string,
    params: Record<string, unknown>,
    callbacks: { onResponse: (resp: RuntimeRpcResponse<unknown>) => void }
  ) => Promise<{ unsubscribe: () => void }> | { unsubscribe: () => void }
  agentSessions?: HarpiaAgentSessionManager
}

function mapRawChatRecordToNativeMessage(
  raw: Record<string, unknown>,
  sessionId: string,
  index: number
): NativeChatMessage {
  const roleRaw = String(raw.role ?? 'assistant').toLowerCase()
  const role: NativeChatMessage['role'] =
    roleRaw === 'user' ||
    roleRaw === 'assistant' ||
    roleRaw === 'tool' ||
    roleRaw === 'reasoning' ||
    roleRaw === 'system'
      ? roleRaw
      : 'assistant'
  const blocks = Array.isArray(raw.blocks)
    ? (raw.blocks as NativeChatMessage['blocks'])
    : [{ type: 'text' as const, text: String(raw.content ?? '') }]
  const timestamp = Number(raw.createdAtMs ?? raw.timestamp ?? 0)
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `msg-${sessionId}-${index}`,
    role,
    source: 'transcript',
    blocks,
    timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null
  }
}

export function createDesktopNativeChatApi(
  transport: HarpiaTransport,
  runtimeClient?: NativeChatRuntimeClientLike
): PreloadApi['nativeChat'] {
  let latestVisualTheme: NativeChatVisualTheme | null = null

  return {
    publishVisualGuestTheme: (theme: NativeChatVisualTheme): void => {
      latestVisualTheme = theme
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent('harpia:native-chat-visual-theme', { detail: latestVisualTheme })
        )
      }
    },

    readSession: async (
      agent: AgentType,
      sessionId: string,
      limit?: number,
      transcriptPath?: string,
      options?: NativeChatReadSessionOptions
    ): Promise<NativeChatReadSessionResult> => {
      if (!sessionId) {
        return { messages: [], hasMore: false }
      }
      try {
        if (runtimeClient) {
          const resp = await runtimeClient.call('nativeChat.readSession', {
            agent,
            sessionId,
            limit,
            transcriptPath,
            wakeWslDistro: options?.wakeWslDistro,
            beforeOffset: options?.beforeOffset
          })
          if (resp.ok && resp.result && typeof resp.result === 'object') {
            const rec = resp.result as Record<string, unknown>
            const rawMsgs = Array.isArray(rec.messages)
              ? (rec.messages as Array<Record<string, unknown>>)
              : []
            return {
              messages: rawMsgs.map((m, idx) => mapRawChatRecordToNativeMessage(m, sessionId, idx)),
              hasMore: rec.hasMore === true
            }
          }
        }
        const raw = (await transport.call('chat.messages', { sessionId })) as
          | { messages?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
          | null
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.messages) ? raw.messages : []
        const bounded = typeof limit === 'number' && limit > 0 ? list.slice(-limit) : list
        return {
          messages: bounded.map((m, idx) => mapRawChatRecordToNativeMessage(m, sessionId, idx)),
          hasMore: typeof limit === 'number' && limit > 0 && list.length > limit
        }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    },

    subscribe: (
      args: NativeChatSubscribeArgs,
      onFrame: (frame: NativeChatSubscriptionFrame) => void
    ): (() => void) => {
      let disposed = false
      let cleanup: (() => void) | null = null

      if (runtimeClient?.subscribe) {
        const subOrPromise = runtimeClient.subscribe(
          'nativeChat.subscribe',
          {
            subscriptionId: args.subscriptionId,
            agent: args.agent,
            sessionId: args.sessionId,
            transcriptPath: args.transcriptPath,
            limit: args.limit,
            wakeWslDistro: args.wakeWslDistro
          },
          {
            onResponse: (resp) => {
              if (disposed || !resp.ok || !resp.result || typeof resp.result !== 'object') return
              onFrame(resp.result as NativeChatSubscriptionFrame)
            }
          }
        )
        void Promise.resolve(subOrPromise).then((handle) => {
          if (disposed) {
            handle.unsubscribe()
          } else {
            cleanup = () => handle.unsubscribe()
          }
        })
      } else if (transport.subscribe) {
        let activeText = ''
        const msgId = `live-${args.sessionId}-${Date.now()}`
        const unsub = transport.subscribe('*', (ev) => {
          if (disposed) return
          const rec = ev as unknown as Record<string, unknown>
          const topic = String(rec.topic ?? rec.type ?? '')
          if (topic !== 'chat.delta') return
          const payload = (rec.payload ?? rec) as Record<string, unknown>
          if (String(payload.sessionId ?? '') !== args.sessionId) return
          const inner = (payload.event ?? payload) as Record<string, unknown>
          const text = typeof inner.text === 'string' ? inner.text : ''
          if (!text) return
          activeText = `${activeText}${text}`
          onFrame({
            type: 'appended',
            messages: [
              {
                id: msgId,
                role: 'assistant',
                source: 'hook',
                blocks: [{ type: 'text', text: activeText }],
                timestamp: Date.now()
              }
            ]
          })
        })
        cleanup = unsub
      }

      return () => {
        disposed = true
        cleanup?.()
        cleanup = null
      }
    },

    getConversationNameFailureOutput: async (sessionId: string): Promise<string | null> => {
      return runtimeClient?.agentSessions?.getConversationNameFailureOutput(sessionId) ?? null
    }
  }
}
