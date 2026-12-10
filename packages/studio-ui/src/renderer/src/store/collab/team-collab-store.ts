import { create } from 'zustand'
import type {
  AnswerCollabDecisionParams,
  CollabAnnotationRecord,
  CollabAttachmentInput,
  CollabDecisionAnsweredEvent,
  CollabDecisionOptionInput,
  CollabDecisionRecord,
  CollabFeedbackBundle,
  CollabMessageRecord,
  CollabTopicRecord,
  CreateCollabAnnotationParams,
  CreateCollabTopicParams,
  CreateStudioDraftParams,
  HarpiaTransport,
  SendCollabMessageParams,
  StudioDraftRecord,
  TeamMemberRecord,
  UpdateCollabAnnotationParams,
  UpdateCollabTopicParams,
  UpsertTeamMemberParams
} from '@harpia/protocol'
import { getActiveHarpiaTransport } from '../../../../bridge/install-harpia-api'
import { callHubCollabRpc } from '../hub/harpia-hub-client'
import { useHarpiaHubStore } from '../hub/harpia-hub-store'

export interface ShareToTeamDraft {
  sourceLabel?: string
  sourceDraftId?: string | null
  body: string
  attachments: CollabAttachmentInput[]
  suggestedQuestion?: string
  suggestedOptions?: CollabDecisionOptionInput[]
  linkedSessionId?: string | null
  defaultAutoResume?: boolean
}

export type ArtifactViewerState =
  | {
      mode: 'team'
      topicId: string
      message: CollabMessageRecord
      attachmentId: string
      initialVariant?: number | null
    }
  | {
      mode: 'draft'
      draftId: string
      initialVariant?: number | null
    }

let transportOverride: HarpiaTransport | null = null

export function setCollabTransportOverride(transport: HarpiaTransport | null): void {
  transportOverride = transport
}

export function resolveCollabTransport(): HarpiaTransport | null {
  return transportOverride ?? getActiveHarpiaTransport()
}

async function callCollabRpc<T>(method: string, params: unknown = {}): Promise<T | null> {
  const hubState = useHarpiaHubStore.getState()
  const hubConn = hubState.connection
  if (!transportOverride && hubConn?.serverUrl && hubConn.token) {
    const localTransport = getActiveHarpiaTransport()
    if (localTransport && hubState.pqStatus?.pqChannelActive) {
      // Route through native Rust Hybrid Post-Quantum channel (X25519+ML-KEM-1024 + AES-256-GCM
      // + automatic Ed25519+ML-DSA-87 decision signing).
      return localTransport.call<T>('hub.pq.rpc', { method, params })
    }
    return callHubCollabRpc<T>(hubConn.serverUrl, hubConn.token, method, params)
  }
  const transport = resolveCollabTransport()
  if (!transport) return null
  return transport.call<T>(method, params)
}

export interface TeamCollabState {
  members: TeamMemberRecord[]
  topics: CollabTopicRecord[]
  drafts: StudioDraftRecord[]
  draftsHydrated: boolean
  activeTopicId: string | null
  messagesByTopic: Record<string, CollabMessageRecord[]>
  annotationsByMessage: Record<string, CollabAnnotationRecord[]>
  loading: boolean
  hydrated: boolean
  error: string | null
  shareDraft: ShareToTeamDraft | null
  viewerState: ArtifactViewerState | null

  hydrate: (workspaceId?: string | null) => Promise<void>
  loadDrafts: () => Promise<StudioDraftRecord[]>
  createDraft: (params: CreateStudioDraftParams) => Promise<StudioDraftRecord | null>
  updateDraftAnnotations: (
    draftId: string,
    annotations: CollabAnnotationRecord[]
  ) => Promise<StudioDraftRecord | null>
  markDraftShared: (
    draftId: string,
    topicId: string,
    messageId?: string | null
  ) => Promise<StudioDraftRecord | null>
  deleteDraft: (draftId: string) => Promise<boolean>
  openDraftViewer: (draftId: string, initialVariant?: number | null) => void
  applyDraftEvent: (payload: StudioDraftRecord | { deletedId?: string }) => void
  upsertMember: (params: UpsertTeamMemberParams) => Promise<TeamMemberRecord | null>
  deleteMember: (id: string) => Promise<boolean>
  createTopic: (params: CreateCollabTopicParams) => Promise<CollabTopicRecord | null>
  updateTopic: (params: UpdateCollabTopicParams) => Promise<CollabTopicRecord | null>
  deleteTopic: (id: string) => Promise<boolean>
  selectTopic: (id: string | null) => Promise<void>
  loadMessages: (topicId: string) => Promise<CollabMessageRecord[]>
  sendMessage: (params: SendCollabMessageParams) => Promise<CollabMessageRecord | null>
  answerDecision: (params: AnswerCollabDecisionParams) => Promise<CollabDecisionRecord | null>
  cancelDecision: (decisionId: string) => Promise<CollabDecisionRecord | null>
  markDecisionResumed: (decisionId: string) => Promise<CollabDecisionRecord | null>

  loadAnnotations: (topicId: string, messageId?: string | null) => Promise<CollabAnnotationRecord[]>
  createAnnotation: (params: CreateCollabAnnotationParams) => Promise<CollabAnnotationRecord | null>
  updateAnnotation: (params: UpdateCollabAnnotationParams) => Promise<CollabAnnotationRecord | null>
  deleteAnnotation: (id: string, messageId?: string) => Promise<boolean>
  getFeedbackBundle: (
    topicId: string,
    messageId?: string | null,
    includeResolved?: boolean
  ) => Promise<CollabFeedbackBundle | null>

  openShareModal: (draft: ShareToTeamDraft) => void
  closeShareModal: () => void
  openArtifactViewer: (
    topicId: string,
    message: CollabMessageRecord,
    attachmentId: string,
    initialVariant?: number | null
  ) => void
  closeArtifactViewer: () => void

  applyTopicEvent: (topic: CollabTopicRecord | { deletedId?: string }) => void
  applyMessageEvent: (message: CollabMessageRecord) => void
  applyDecisionAnsweredEvent: (event: CollabDecisionAnsweredEvent) => void
  applyAnnotationEvent: (
    payload:
      | CollabAnnotationRecord
      | { deletedId?: string; topicId?: string; messageId?: string; attachmentId?: string }
  ) => void
}

function upsertById<T extends { id: string }>(items: T[], item: T, prepend = false): T[] {
  const idx = items.findIndex((entry) => entry.id === item.id)
  if (idx === -1) {
    return prepend ? [item, ...items] : [...items, item]
  }
  const next = items.slice()
  next[idx] = item
  return next
}

let inFlightHydrate: Promise<void> | null = null
const inFlightMessages = new Map<string, Promise<CollabMessageRecord[]>>()
const inFlightAnnotations = new Map<string, Promise<CollabAnnotationRecord[]>>()
const messagesFetchedAt = new Map<string, number>()
const annotationsFetchedAt = new Map<string, number>()
const FRESH_WS_CACHE_TTL_MS = 15_000

export function resetCollabFetchCaches(): void {
  messagesFetchedAt.clear()
  annotationsFetchedAt.clear()
}

function isHubRealtimeSynced(): boolean {
  const hub = useHarpiaHubStore.getState()
  return Boolean(hub.connection && hub.connectionState === 'connected')
}

export const useTeamCollabStore = create<TeamCollabState>((set, get) => ({
  members: [],
  topics: [],
  drafts: [],
  draftsHydrated: false,
  activeTopicId: null,
  messagesByTopic: {},
  annotationsByMessage: {},
  loading: false,
  hydrated: false,
  error: null,
  shareDraft: null,
  viewerState: null,

  loadDrafts: async () => {
    const transport = resolveCollabTransport()
    if (!transport) return get().drafts
    try {
      const list = await transport.call<StudioDraftRecord[]>('studio.draft.list', {})
      const safe = Array.isArray(list) ? list : []
      set({ drafts: safe, draftsHydrated: true })
      return safe
    } catch {
      return get().drafts
    }
  },

  createDraft: async (params) => {
    const transport = resolveCollabTransport()
    if (!transport) return null
    const created = await transport.call<StudioDraftRecord>('studio.draft.create', params)
    if (!created) return null
    get().applyDraftEvent(created)
    return created
  },

  updateDraftAnnotations: async (draftId, annotations) => {
    // Optimistically update local state immediately for zero-latency pin/region placement.
    set((s) => ({
      drafts: s.drafts.map((d) =>
        d.id === draftId ? { ...d, annotations, updatedAtMs: Date.now() } : d
      )
    }))
    const transport = resolveCollabTransport()
    if (!transport) {
      return get().drafts.find((d) => d.id === draftId) ?? null
    }
    const updated = await transport.call<StudioDraftRecord>('studio.draft.updateAnnotations', {
      id: draftId,
      annotations
    })
    if (updated) {
      get().applyDraftEvent(updated)
    }
    return updated
  },

  markDraftShared: async (draftId, topicId, messageId = null) => {
    set((s) => ({
      drafts: s.drafts.map((d) =>
        d.id === draftId
          ? { ...d, sharedTopicId: topicId, sharedMessageId: messageId, updatedAtMs: Date.now() }
          : d
      )
    }))
    const transport = resolveCollabTransport()
    if (!transport) {
      return get().drafts.find((d) => d.id === draftId) ?? null
    }
    const updated = await transport.call<StudioDraftRecord>('studio.draft.markShared', {
      id: draftId,
      topicId,
      messageId
    })
    if (updated) {
      get().applyDraftEvent(updated)
    }
    return updated
  },

  deleteDraft: async (draftId) => {
    const transport = resolveCollabTransport()
    if (!transport) return false
    const deleted = await transport.call<boolean>('studio.draft.delete', { id: draftId })
    if (deleted) {
      get().applyDraftEvent({ deletedId: draftId })
    }
    return Boolean(deleted)
  },

  openDraftViewer: (draftId, initialVariant = null) => {
    set({ viewerState: { mode: 'draft', draftId, initialVariant } })
  },

  applyDraftEvent: (payload) => {
    if ('deletedId' in payload && payload.deletedId) {
      const deletedId = payload.deletedId
      set((s) => ({
        drafts: s.drafts.filter((d) => d.id !== deletedId),
        viewerState:
          s.viewerState?.mode === 'draft' && s.viewerState.draftId === deletedId
            ? null
            : s.viewerState
      }))
      return
    }
    const draft = payload as StudioDraftRecord
    if (!draft?.id) return
    set((s) => ({
      drafts: upsertById(s.drafts, draft, true).sort((a, b) => b.createdAtMs - a.createdAtMs),
      draftsHydrated: true
    }))
  },

  hydrate: async (workspaceId) => {
    const hubConn = useHarpiaHubStore.getState().connection
    const transport = resolveCollabTransport()
    if (!hubConn && !transport) return
    if (inFlightHydrate) {
      return inFlightHydrate
    }
    set({ loading: true, error: null })
    const run = (async () => {
      try {
        const [members, topics] = await Promise.all([
          callCollabRpc<TeamMemberRecord[]>('collab.member.list', {}),
          callCollabRpc<CollabTopicRecord[]>('collab.topic.list', {
            workspaceId: hubConn ? null : (workspaceId ?? null),
            includeArchived: false
          })
        ])
        set({
          members: Array.isArray(members) ? members : [],
          topics: Array.isArray(topics) ? topics : [],
          loading: false,
          hydrated: true
        })
      } catch (err) {
        set({
          loading: false,
          error: err instanceof Error ? err.message : String(err)
        })
      } finally {
        inFlightHydrate = null
      }
    })()
    inFlightHydrate = run
    return run
  },

  upsertMember: async (params) => {
    const member = await callCollabRpc<TeamMemberRecord>('collab.member.upsert', params)
    if (!member) return null
    set((s) => ({ members: upsertById(s.members, member) }))
    return member
  },

  deleteMember: async (id) => {
    const deleted = await callCollabRpc<boolean>('collab.member.delete', { id })
    if (deleted) {
      set((s) => ({ members: s.members.filter((m) => m.id !== id) }))
    }
    return Boolean(deleted)
  },

  createTopic: async (params) => {
    const topic = await callCollabRpc<CollabTopicRecord>('collab.topic.create', params)
    if (!topic) return null
    set((s) => ({
      topics: upsertById(s.topics, topic, true),
      activeTopicId: topic.id
    }))
    return topic
  },

  updateTopic: async (params) => {
    const topic = await callCollabRpc<CollabTopicRecord>('collab.topic.update', params)
    if (!topic) return null
    set((s) => ({
      topics: upsertById(s.topics, topic).sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    }))
    return topic
  },

  deleteTopic: async (id) => {
    const deleted = await callCollabRpc<boolean>('collab.topic.delete', { id })
    if (deleted) {
      set((s) => {
        const restMessages = { ...s.messagesByTopic }
        delete restMessages[id]
        return {
          topics: s.topics.filter((t) => t.id !== id),
          activeTopicId: s.activeTopicId === id ? null : s.activeTopicId,
          messagesByTopic: restMessages
        }
      })
    }
    return Boolean(deleted)
  },

  selectTopic: async (id) => {
    set({ activeTopicId: id })
    if (!id) return

    const topic = get().topics.find((t) => t.id === id)
    const now = Date.now()
    const hasCachedMsgs = Object.prototype.hasOwnProperty.call(get().messagesByTopic, id)
    const msgAge = now - (messagesFetchedAt.get(id) ?? 0)
    const annAge = now - (annotationsFetchedAt.get(id) ?? 0)
    const wsLive = isHubRealtimeSynced()

    // Optimistically clear unread badge in UI immediately while syncing in parallel.
    const tasks: Array<Promise<unknown>> = []
    if (!hasCachedMsgs || !wsLive || msgAge > FRESH_WS_CACHE_TTL_MS) {
      tasks.push(get().loadMessages(id))
    }
    if (!wsLive || annAge > FRESH_WS_CACHE_TTL_MS || !annotationsFetchedAt.has(id)) {
      tasks.push(get().loadAnnotations(id))
    }
    if (topic && topic.unreadCount > 0) {
      set((s) => ({
        topics: upsertById(s.topics, { ...topic, unreadCount: 0 })
      }))
      tasks.push(
        callCollabRpc<CollabTopicRecord>('collab.topic.markRead', { id })
          .then((updated) => {
            if (updated) {
              set((s) => ({ topics: upsertById(s.topics, updated) }))
            }
          })
          .catch(() => {
            // Non-fatal
          })
      )
    }

    if (tasks.length > 0) {
      // If we already have cached messages, return immediately so UI switches in 0ms
      // while background revalidation completes.
      if (hasCachedMsgs) {
        void Promise.all(tasks)
      } else {
        await Promise.all(tasks)
      }
    }
  },

  loadMessages: async (topicId) => {
    const existing = inFlightMessages.get(topicId)
    if (existing) return existing

    const run = (async () => {
      try {
        const messages = await callCollabRpc<CollabMessageRecord[]>('collab.message.list', {
          topicId,
          limit: 200
        })
        const safeList = Array.isArray(messages) ? messages : []
        messagesFetchedAt.set(topicId, Date.now())
        set((s) => ({
          messagesByTopic: {
            ...s.messagesByTopic,
            [topicId]: safeList
          }
        }))
        return safeList
      } finally {
        inFlightMessages.delete(topicId)
      }
    })()
    inFlightMessages.set(topicId, run)
    return run
  },

  sendMessage: async (params) => {
    const message = await callCollabRpc<CollabMessageRecord>('collab.message.send', params)
    if (!message) return null
    get().applyMessageEvent(message)
    // Update topic metadata in-place immediately instead of triggering a redundant full hydrate().
    set((s) => {
      const topic = s.topics.find((t) => t.id === message.topicId)
      if (!topic) return s
      const preview =
        message.body.trim().slice(0, 120) ||
        (message.decision ? `Decision: ${message.decision.question.slice(0, 100)}` : null) ||
        (message.attachments[0] ? `Shared ${message.attachments[0].title.slice(0, 100)}` : topic.lastMessagePreview)
      const updatedTopic: CollabTopicRecord = {
        ...topic,
        status: message.decision ? 'waiting-decision' : topic.status === 'resolved' ? 'open' : topic.status,
        pendingDecisionCount: topic.pendingDecisionCount + (message.decision ? 1 : 0),
        lastMessagePreview: preview,
        updatedAtMs: message.createdAtMs
      }
      return {
        topics: upsertById(s.topics, updatedTopic).sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      }
    })
    return message
  },

  answerDecision: async (params) => {
    let topicIdHint: string | undefined = get().activeTopicId ?? undefined
    if (params.decisionId) {
      for (const [tid, msgs] of Object.entries(get().messagesByTopic)) {
        if (msgs.some((m) => m.decision?.id === params.decisionId)) {
          topicIdHint = tid
          break
        }
      }
    }
    const payload = topicIdHint ? { ...params, topicId: topicIdHint } : params
    const decision = await callCollabRpc<CollabDecisionRecord>('collab.decision.answer', payload)
    if (!decision) return null
    // Patch the resolved decision in-place immediately (0 extra round-trips; WS also delivers reply + topic update).
    set((s) => {
      const list = s.messagesByTopic[decision.topicId] ?? []
      const updatedMsgs = list.map((msg) =>
        msg.decision?.id === decision.id ? { ...msg, decision } : msg
      )
      const viewer =
        s.viewerState?.mode === 'team' && s.viewerState.topicId === decision.topicId
          ? {
              ...s.viewerState,
              message:
                updatedMsgs.find((m) => m.id === s.viewerState?.message.id) ?? s.viewerState.message
            }
          : s.viewerState
      const existingTopic = s.topics.find((t) => t.id === decision.topicId)
      const nextTopics = existingTopic
        ? upsertById(s.topics, {
            ...existingTopic,
            pendingDecisionCount: Math.max(0, existingTopic.pendingDecisionCount - 1),
            status:
              Math.max(0, existingTopic.pendingDecisionCount - 1) > 0
                ? 'waiting-decision'
                : decision.verdict === 'revise'
                  ? 'open'
                  : 'resolved',
            updatedAtMs: decision.updatedAtMs
          }).sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        : s.topics
      return {
        messagesByTopic: {
          ...s.messagesByTopic,
          [decision.topicId]: updatedMsgs
        },
        topics: nextTopics,
        viewerState: viewer
      }
    })
    if (!isHubRealtimeSynced()) {
      void get().loadMessages(decision.topicId)
    }
    return decision
  },

  cancelDecision: async (decisionId) => {
    const decision = await callCollabRpc<CollabDecisionRecord>('collab.decision.cancel', {
      decisionId
    })
    if (!decision) return null
    set((s) => {
      const list = s.messagesByTopic[decision.topicId] ?? []
      const updatedMsgs = list.map((msg) =>
        msg.decision?.id === decision.id ? { ...msg, decision } : msg
      )
      const existingTopic = s.topics.find((t) => t.id === decision.topicId)
      const nextTopics = existingTopic
        ? upsertById(s.topics, {
            ...existingTopic,
            pendingDecisionCount: Math.max(0, existingTopic.pendingDecisionCount - 1),
            status: Math.max(0, existingTopic.pendingDecisionCount - 1) > 0 ? 'waiting-decision' : 'open',
            updatedAtMs: decision.updatedAtMs
          })
        : s.topics
      return {
        messagesByTopic: { ...s.messagesByTopic, [decision.topicId]: updatedMsgs },
        topics: nextTopics
      }
    })
    return decision
  },

  markDecisionResumed: async (decisionId) => {
    const decision = await callCollabRpc<CollabDecisionRecord>('collab.decision.markResumed', {
      decisionId
    })
    if (!decision) return null
    set((s) => {
      const list = s.messagesByTopic[decision.topicId] ?? []
      const updatedMsgs = list.map((msg) =>
        msg.decision?.id === decision.id ? { ...msg, decision } : msg
      )
      const viewer =
        s.viewerState?.mode === 'team' && s.viewerState.topicId === decision.topicId
          ? {
              ...s.viewerState,
              message:
                updatedMsgs.find((m) => m.id === s.viewerState?.message.id) ?? s.viewerState.message
            }
          : s.viewerState
      return {
        messagesByTopic: { ...s.messagesByTopic, [decision.topicId]: updatedMsgs },
        viewerState: viewer
      }
    })
    return decision
  },

  loadAnnotations: async (topicId, messageId = null) => {
    const cacheKey = messageId ? `${topicId}:${messageId}` : topicId
    const existing = inFlightAnnotations.get(cacheKey)
    if (existing) return existing

    const run = (async () => {
      try {
        const list = await callCollabRpc<CollabAnnotationRecord[]>('collab.annotation.list', {
          topicId,
          messageId,
          attachmentId: null
        })
        const safeList = Array.isArray(list) ? list : []
        const now = Date.now()
        annotationsFetchedAt.set(cacheKey, now)
        set((s) => {
          const next = { ...s.annotationsByMessage }
          if (messageId) {
            next[messageId] = safeList
          } else {
            const grouped: Record<string, CollabAnnotationRecord[]> = {}
            for (const msg of s.messagesByTopic[topicId] ?? []) {
              grouped[msg.id] = []
              annotationsFetchedAt.set(`${topicId}:${msg.id}`, now)
            }
            for (const ann of safeList) {
              if (!grouped[ann.messageId]) grouped[ann.messageId] = []
              grouped[ann.messageId].push(ann)
              annotationsFetchedAt.set(`${topicId}:${ann.messageId}`, now)
            }
            for (const [mid, anns] of Object.entries(grouped)) {
              next[mid] = anns
            }
          }
          return { annotationsByMessage: next }
        })
        return safeList
      } finally {
        inFlightAnnotations.delete(cacheKey)
      }
    })()
    inFlightAnnotations.set(cacheKey, run)
    return run
  },

  createAnnotation: async (params) => {
    const created = await callCollabRpc<CollabAnnotationRecord>('collab.annotation.create', params)
    if (!created) return null
    get().applyAnnotationEvent(created)
    return created
  },

  updateAnnotation: async (params) => {
    const updated = await callCollabRpc<CollabAnnotationRecord>('collab.annotation.update', params)
    if (!updated) return null
    get().applyAnnotationEvent(updated)
    return updated
  },

  deleteAnnotation: async (id, messageId) => {
    const deleted = await callCollabRpc<boolean>('collab.annotation.delete', { id })
    if (deleted) {
      get().applyAnnotationEvent({ deletedId: id, messageId })
    }
    return Boolean(deleted)
  },

  getFeedbackBundle: async (topicId, messageId = null, includeResolved = true) => {
    return callCollabRpc<CollabFeedbackBundle>('collab.feedback.bundle', {
      topicId,
      messageId,
      includeResolved
    })
  },

  openShareModal: (draft) => set({ shareDraft: draft }),
  closeShareModal: () => set({ shareDraft: null }),

  openArtifactViewer: (topicId, message, attachmentId, initialVariant = null) => {
    set({ viewerState: { mode: 'team', topicId, message, attachmentId, initialVariant } })
    const cacheKey = `${topicId}:${message.id}`
    const age = Date.now() - (annotationsFetchedAt.get(cacheKey) ?? 0)
    const hasCached = Object.prototype.hasOwnProperty.call(get().annotationsByMessage, message.id)
    if (!hasCached || !isHubRealtimeSynced() || age > FRESH_WS_CACHE_TTL_MS) {
      void get().loadAnnotations(topicId, message.id)
    }
  },
  closeArtifactViewer: () => set({ viewerState: null }),

  applyTopicEvent: (payload) => {
    if ('deletedId' in payload && payload.deletedId) {
      set((s) => ({
        topics: s.topics.filter((t) => t.id !== payload.deletedId),
        activeTopicId: s.activeTopicId === payload.deletedId ? null : s.activeTopicId
      }))
      return
    }
    const topic = payload as CollabTopicRecord
    if (!topic?.id) return
    set((s) => ({
      topics: upsertById(s.topics, topic).sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    }))
  },

  applyMessageEvent: (message) => {
    if (!message?.id || !message.topicId) return
    set((s) => {
      const existing = s.messagesByTopic[message.topicId] ?? []
      return {
        messagesByTopic: {
          ...s.messagesByTopic,
          [message.topicId]: upsertById(existing, message)
        }
      }
    })
  },

  applyDecisionAnsweredEvent: (event) => {
    set((s) => {
      const list = s.messagesByTopic[event.topicId]
      if (!list) return s
      const updated = list.map((msg) => {
        if (msg.decision?.id !== event.decisionId) return msg
        return {
          ...msg,
          decision: {
            ...msg.decision,
            status: 'answered' as const,
            verdict: event.verdict ?? msg.decision.verdict,
            selectedOptionId: event.selectedOptionId,
            selectedOptionLabel: event.selectedOptionLabel,
            customAnswer: event.customAnswer,
            comment: event.comment,
            answeredByMemberId: event.answeredByMemberId,
            answeredByName: event.answeredByName,
            answeredAtMs: event.answeredAtMs,
            pqSignatureVerified: event.pqSignatureVerified,
            pqSignerFingerprint: event.pqSignerFingerprint,
            pqSignatureJson: event.pqSignatureJson,
            pqSignerPublicKeyJson: event.pqSignerPublicKeyJson
          }
        }
      })
      const viewer =
        s.viewerState?.mode === 'team' && s.viewerState.topicId === event.topicId
          ? {
              ...s.viewerState,
              message: updated.find((m) => m.id === s.viewerState?.message.id) ?? s.viewerState.message
            }
          : s.viewerState
      const nextAnnotations = { ...s.annotationsByMessage }
      if (event.annotations && event.annotations.length > 0) {
        const targetMsgId = event.annotations[0].messageId
        nextAnnotations[targetMsgId] = event.annotations
      }
      return {
        messagesByTopic: {
          ...s.messagesByTopic,
          [event.topicId]: updated
        },
        annotationsByMessage: nextAnnotations,
        viewerState: viewer
      }
    })
  },

  applyAnnotationEvent: (payload) => {
    if ('deletedId' in payload && payload.deletedId) {
      const deletedId = payload.deletedId
      set((s) => {
        const next: Record<string, CollabAnnotationRecord[]> = {}
        for (const [mid, list] of Object.entries(s.annotationsByMessage)) {
          next[mid] = list.filter((a) => a.id !== deletedId)
        }
        return { annotationsByMessage: next }
      })
      return
    }
    const ann = payload as CollabAnnotationRecord
    if (!ann?.id || !ann.messageId) return
    set((s) => {
      const existing = s.annotationsByMessage[ann.messageId] ?? []
      return {
        annotationsByMessage: {
          ...s.annotationsByMessage,
          [ann.messageId]: upsertById(existing, ann).sort((a, b) => a.number - b.number)
        }
      }
    })
  }
}))

export function selectTeamCollabAttentionCount(state: TeamCollabState): number {
  return state.topics.reduce(
    (sum, topic) => sum + (topic.unreadCount || 0) + (topic.pendingDecisionCount || 0),
    0
  )
}
