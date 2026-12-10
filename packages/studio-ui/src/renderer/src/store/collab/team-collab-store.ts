import { create } from 'zustand'
import type {
  AnswerCollabDecisionParams,
  CollabAttachmentInput,
  CollabDecisionAnsweredEvent,
  CollabDecisionOptionInput,
  CollabDecisionRecord,
  CollabMessageRecord,
  CollabTopicRecord,
  CreateCollabTopicParams,
  HarpiaTransport,
  SendCollabMessageParams,
  TeamMemberRecord,
  UpdateCollabTopicParams,
  UpsertTeamMemberParams
} from '@harpia/protocol'
import { getActiveHarpiaTransport } from '../../../../bridge/install-harpia-api'
import { callHubCollabRpc } from '../hub/harpia-hub-client'
import { useHarpiaHubStore } from '../hub/harpia-hub-store'

export interface ShareToTeamDraft {
  sourceLabel?: string
  body: string
  attachments: CollabAttachmentInput[]
  suggestedQuestion?: string
  suggestedOptions?: CollabDecisionOptionInput[]
  linkedSessionId?: string | null
  defaultAutoResume?: boolean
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
  activeTopicId: string | null
  messagesByTopic: Record<string, CollabMessageRecord[]>
  loading: boolean
  hydrated: boolean
  error: string | null
  shareDraft: ShareToTeamDraft | null
  viewerState: {
    topicId: string
    message: CollabMessageRecord
    attachmentId: string
    initialVariant?: number | null
  } | null

  hydrate: (workspaceId?: string | null) => Promise<void>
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

export const useTeamCollabStore = create<TeamCollabState>((set, get) => ({
  members: [],
  topics: [],
  activeTopicId: null,
  messagesByTopic: {},
  loading: false,
  hydrated: false,
  error: null,
  shareDraft: null,
  viewerState: null,

  hydrate: async (workspaceId) => {
    const hubConn = useHarpiaHubStore.getState().connection
    const transport = resolveCollabTransport()
    if (!hubConn && !transport) return
    set({ loading: true, error: null })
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
    }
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
    await get().loadMessages(id)
    const topic = get().topics.find((t) => t.id === id)
    if (topic && topic.unreadCount > 0) {
      try {
        const updated = await callCollabRpc<CollabTopicRecord>('collab.topic.markRead', { id })
        if (updated) {
          set((s) => ({ topics: upsertById(s.topics, updated) }))
        }
      } catch {
        // Non-fatal
      }
    }
  },

  loadMessages: async (topicId) => {
    const messages = await callCollabRpc<CollabMessageRecord[]>('collab.message.list', {
      topicId,
      limit: 200
    })
    const safeList = Array.isArray(messages) ? messages : []
    set((s) => ({
      messagesByTopic: {
        ...s.messagesByTopic,
        [topicId]: safeList
      }
    }))
    return safeList
  },

  sendMessage: async (params) => {
    const message = await callCollabRpc<CollabMessageRecord>('collab.message.send', params)
    if (!message) return null
    get().applyMessageEvent(message)
    // Refresh topic metadata for updated preview / pending counts.
    await get().hydrate()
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
    await get().loadMessages(decision.topicId)
    await get().hydrate()
    // Keep open artifact modal in sync with the resolved decision.
    const viewer = get().viewerState
    if (viewer && viewer.topicId === decision.topicId) {
      const latestMsg = get().messagesByTopic[decision.topicId]?.find(
        (m) => m.id === viewer.message.id
      )
      if (latestMsg) {
        set({ viewerState: { ...viewer, message: latestMsg } })
      }
    }
    return decision
  },

  cancelDecision: async (decisionId) => {
    const decision = await callCollabRpc<CollabDecisionRecord>('collab.decision.cancel', {
      decisionId
    })
    if (!decision) return null
    await get().loadMessages(decision.topicId)
    await get().hydrate()
    return decision
  },

  markDecisionResumed: async (decisionId) => {
    const decision = await callCollabRpc<CollabDecisionRecord>('collab.decision.markResumed', {
      decisionId
    })
    if (!decision) return null
    await get().loadMessages(decision.topicId)
    return decision
  },

  openShareModal: (draft) => set({ shareDraft: draft }),
  closeShareModal: () => set({ shareDraft: null }),

  openArtifactViewer: (topicId, message, attachmentId, initialVariant = null) =>
    set({ viewerState: { topicId, message, attachmentId, initialVariant } }),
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
            selectedOptionId: event.selectedOptionId,
            selectedOptionLabel: event.selectedOptionLabel,
            customAnswer: event.customAnswer,
            comment: event.comment,
            answeredByMemberId: event.answeredByMemberId,
            answeredByName: event.answeredByName,
            answeredAtMs: event.answeredAtMs
          }
        }
      })
      const viewer =
        s.viewerState && s.viewerState.topicId === event.topicId
          ? {
              ...s.viewerState,
              message: updated.find((m) => m.id === s.viewerState?.message.id) ?? s.viewerState.message
            }
          : s.viewerState
      return {
        messagesByTopic: {
          ...s.messagesByTopic,
          [event.topicId]: updated
        },
        viewerState: viewer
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
