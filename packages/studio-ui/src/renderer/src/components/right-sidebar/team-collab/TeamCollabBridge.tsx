import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import type {
  CollabAnnotationRecord,
  CollabDecisionAnsweredEvent,
  CollabMessageRecord,
  CollabTopicRecord,
  HarpiaTransport,
  PushEvent,
  StudioDraftRecord
} from '@harpia/protocol'
import { useAppStore } from '@/store/index'
import {
  resetCollabFetchCaches,
  resolveCollabTransport,
  useTeamCollabStore
} from '@/store/collab/team-collab-store'
import {
  subscribeHarpiaHubEvents,
  useHarpiaHubStore
} from '@/store/hub/harpia-hub-store'
import { getActiveHarpiaRuntimeClient } from '../../../../../bridge/install-harpia-api'
import { HarpiaHubModal } from './HarpiaHubModal'
import { SendToTeamDialog } from './SendToTeamDialog'
import { TeamArtifactDecisionModal } from './TeamArtifactDecisionModal'

type VerifyDecisionResponse = {
  verified?: boolean
  signatureVerified?: boolean
  reason?: string
}

export type AutoResumeVerificationResult =
  | { verified: true; promptText: string }
  | { verified: false; reason: string }

/**
 * Constructs an auto-resume prompt strictly from cryptographically verified decision fields
 * rather than forwarding untrusted server-supplied `event.resumePrompt`.
 */
export function buildVerifiedAutoResumePrompt(event: CollabDecisionAnsweredEvent): string {
  const lines: string[] = [
    `[PQ-Verified Team Decision: ${event.topicTitle}]`,
    `Question: ${event.question}`,
    `Reviewer: ${event.answeredByName}`,
    `Verdict: ${event.verdict ?? 'answered'}`
  ]
  if (event.selectedOptionLabel || event.selectedOptionId) {
    lines.push(`Selected option: ${event.selectedOptionLabel ?? event.selectedOptionId}`)
  }
  if (event.customAnswer) {
    lines.push(`Answer: ${event.customAnswer}`)
  }
  if (event.comment) {
    lines.push(`Comment: ${event.comment}`)
  }
  return lines.join('\n')
}

/**
 * Fail-closed cryptographic verification gate before auto-resuming a local AI session from a
 * collab decision event. Refuses auto-resume unless local Rust `hub.pq.verifyDecision` confirms
 * a valid PQ signature against pinned identity keys.
 */
export async function verifyDecisionForAutoResume(params: {
  event: CollabDecisionAnsweredEvent
  hubId: string | null
  transport: HarpiaTransport | null
}): Promise<AutoResumeVerificationResult> {
  if (!params.transport) {
    return { verified: false, reason: 'Local Post-Quantum signature verifier is unavailable.' }
  }
  if (!params.hubId) {
    return {
      verified: false,
      reason: 'Missing authenticated Hub identity required for Post-Quantum signature verification.'
    }
  }
  let check: VerifyDecisionResponse | null = null
  try {
    check = await params.transport.call<VerifyDecisionResponse>('hub.pq.verifyDecision', {
      hubId: params.hubId,
      event: params.event
    })
  } catch (err) {
    return {
      verified: false,
      reason: err instanceof Error ? err.message : 'Local Post-Quantum signature verification failed.'
    }
  }
  const signatureVerified = check?.signatureVerified === true || check?.verified === true
  if (!signatureVerified) {
    return {
      verified: false,
      reason:
        check?.reason ??
        'Decision is missing a verified hybrid Post-Quantum signature.'
    }
  }
  return {
    verified: true,
    promptText: buildVerifiedAutoResumePrompt(params.event)
  }
}

/**
 * Global Harpia Hub & Harpia Collab bridge mounted once inside App:
 * - Restores Harpia Hub Server connection (remote or local-hosted) on startup
 * - Keeps Harpia Collab synced over both local runtime events and live Harpia Hub WebSocket events
 * - Notifies the user immediately when a teammate answers a decision
 * - Automatically resumes the waiting local AI chat session when auto-resume is armed
 * - Hosts Harpia Hub Center, Interactive Artifact Viewer, and Send-to-Team dialogs
 */
export function TeamCollabBridge(): React.JSX.Element {
  const resumedDecisionIdsRef = useRef<Set<string>>(new Set())
  const lastHubContextKeyRef = useRef<string | null>(null)
  const hubConnection = useHarpiaHubStore((s) => s.connection)
  const hubInitialized = useHarpiaHubStore((s) => s.initialized)
  const pqChannelActive = useHarpiaHubStore((s) => s.pqStatus?.pqChannelActive ?? false)

  useEffect(() => {
    void useHarpiaHubStore.getState().initialize()
    void useTeamCollabStore.getState().loadDrafts()
  }, [])

  // Single deduplicated hydration effect whenever Hub initialization completes,
  // connection target changes (local <-> remote Hub), or the PQ channel activates.
  useEffect(() => {
    if (!hubInitialized) return
    const nextKey = `${hubConnection?.hubId ?? 'local'}|${hubConnection?.serverUrl ?? ''}|${hubConnection?.userId ?? ''}|${pqChannelActive ? 'pq' : 'std'}`
    if (lastHubContextKeyRef.current === nextKey) return
    const prevBase = lastHubContextKeyRef.current?.split('|').slice(0, 3).join('|') ?? null
    const nextBase = nextKey.split('|').slice(0, 3).join('|')
    lastHubContextKeyRef.current = nextKey

    if (prevBase !== null && prevBase !== nextBase) {
      resetCollabFetchCaches()
      useTeamCollabStore.setState({ activeTopicId: null, messagesByTopic: {} })
    }
    void useTeamCollabStore.getState().hydrate()
  }, [hubInitialized, hubConnection?.hubId, hubConnection?.serverUrl, hubConnection?.userId, pqChannelActive])

  useEffect(() => {
    const handleCollabEvent = (ev: PushEvent): void => {
      if (ev.topic === 'studio.draft.created' || ev.topic === 'studio.draft.changed') {
        const payload = ev.payload as StudioDraftRecord | { deletedId?: string }
        const collab = useTeamCollabStore.getState()
        const prevViewer = collab.viewerState
        const prevDraft =
          prevViewer?.mode === 'draft'
            ? collab.drafts.find((d) => d.id === prevViewer.draftId) ?? null
            : null
        collab.applyDraftEvent(payload)

        if (ev.topic === 'studio.draft.created' && 'id' in payload && payload.id) {
          const created = payload
          const initVariant = created.kind === 'ui-explore' ? 1 : null
          // If the user is already working on this same design group in the Design Studio,
          // seamlessly advance to the new Round R{n} in place!
          if (
            prevViewer?.mode === 'draft' &&
            prevDraft &&
            prevDraft.groupKey === created.groupKey &&
            prevDraft.id !== created.id
          ) {
            collab.openDraftViewer(created.id, initVariant)
            toast.success(`Round R${created.roundNumber} ready: ${created.title}`, {
              description: 'Updated live in your Design Studio workbench.'
            })
          } else if (!created.sharedTopicId) {
            toast.info(
              created.roundNumber > 1
                ? `Design draft R${created.roundNumber} ready: ${created.title}`
                : `Private design draft ready: ${created.title}`,
              {
                description:
                  'Inspect, select areas, drop notes, and refine with AI before sending to your team.',
                duration: 10000,
                action: {
                  label: 'Open Design Studio',
                  onClick: () => {
                    useTeamCollabStore.getState().openDraftViewer(created.id, initVariant)
                  }
                }
              }
            )
          }
        }
        return
      }
      if (ev.topic === 'collab.member.changed') {
        void useTeamCollabStore.getState().hydrate()
        void useHarpiaHubStore.getState().refreshTeamAdmin()
        return
      }
      if (ev.topic === 'collab.topic.changed') {
        useTeamCollabStore
          .getState()
          .applyTopicEvent(ev.payload as CollabTopicRecord | { deletedId?: string })
        return
      }
      if (ev.topic === 'collab.annotation.changed') {
        useTeamCollabStore
          .getState()
          .applyAnnotationEvent(
            ev.payload as
              | CollabAnnotationRecord
              | { deletedId?: string; topicId?: string; messageId?: string; attachmentId?: string }
          )
        return
      }
      if (ev.topic === 'collab.message.created') {
        const msg = ev.payload as CollabMessageRecord
        useTeamCollabStore.getState().applyMessageEvent(msg)

        // Instant fast-pace reviewer notification when a teammate shares a design or decision.
        const hubState = useHarpiaHubStore.getState()
        const myUserId = hubState.connection?.userId ?? null
        const fromOtherUser = Boolean(
          myUserId && msg?.senderMemberId && msg.senderMemberId !== myUserId
        )
        const reviewableAtt = msg?.attachments?.find(
          (a) => a.kind === 'html-artifact' || a.kind === 'image'
        )
        if (
          fromOtherUser &&
          hubState.collabPrefs.desktopNotifications &&
          (msg.decision || reviewableAtt)
        ) {
          const openReviewNow = (): void => {
            const app = useAppStore.getState()
            if (!app.activeWorktreeId) {
              app.openHarpiaHubPage()
            } else {
              if (!app.rightSidebarOpen) {
                app.toggleRightSidebar()
              }
              app.setRightSidebarTab('team-collab')
            }
            const collab = useTeamCollabStore.getState()
            void collab.selectTopic(msg.topicId)
            if (reviewableAtt) {
              collab.openArtifactViewer(msg.topicId, msg, reviewableAtt.id, 1)
            }
          }
          toast.info(
            msg.decision
              ? `${msg.senderName} requested your design decision`
              : `${msg.senderName} shared ${reviewableAtt?.title ?? 'a design preview'}`,
            {
              description: msg.decision?.question ?? (msg.body || reviewableAtt?.title),
              duration: 10000,
              action: {
                label: reviewableAtt ? 'Inspect & Review' : 'Open Topic',
                onClick: openReviewNow
              }
            }
          )
        }
        return
      }
      if (ev.topic === 'collab.decision.answered') {
        const event = ev.payload as CollabDecisionAnsweredEvent
        if (!event?.decisionId) return

        useTeamCollabStore.getState().applyDecisionAnsweredEvent(event)

        const chosen = event.selectedOptionLabel ?? event.customAnswer ?? 'Answered'
        const verdictPrefix =
          event.verdict === 'revise' ? 'requested revision on' : 'approved'
        const noteCount = event.annotations?.filter((a) => a.status === 'open').length ?? 0
        const noteBadge =
          noteCount > 0 ? ` (${noteCount} area note${noteCount === 1 ? '' : 's'})` : ''
        const openTopic = (): void => {
          const app = useAppStore.getState()
          if (!app.activeWorktreeId) {
            app.openHarpiaHubPage()
          } else {
            if (!app.rightSidebarOpen) {
              app.toggleRightSidebar()
            }
            app.setRightSidebarTab('team-collab')
          }
          void useTeamCollabStore.getState().selectTopic(event.topicId)
        }

        const hubState = useHarpiaHubStore.getState()
        if (hubState.collabPrefs.desktopNotifications) {
          toast.success(`${event.answeredByName} ${verdictPrefix} "${chosen}"${noteBadge}`, {
            description: event.comment
              ? `${event.topicTitle}: "${event.comment}"`
              : `Topic: ${event.topicTitle}`,
            duration: 9000,
            action: {
              label: 'Open Topic',
              onClick: openTopic
            }
          })
        }

        if (
          event.autoResumeAgent &&
          event.linkedSessionId &&
          !resumedDecisionIdsRef.current.has(event.decisionId)
        ) {
          const runtimeClient = getActiveHarpiaRuntimeClient()
          if (runtimeClient && runtimeClient.agentSessions.hasSession(event.linkedSessionId)) {
            resumedDecisionIdsRef.current.add(event.decisionId)
            const verifyAndResume = async (): Promise<void> => {
              const currentHub = useHarpiaHubStore.getState()
              const activeConn = currentHub.connection
              const localTransport = resolveCollabTransport()
              const verification = await verifyDecisionForAutoResume({
                event,
                hubId: activeConn?.hubId ?? null,
                transport: localTransport
              })
              if (!verification.verified) {
                resumedDecisionIdsRef.current.delete(event.decisionId)
                toast.warning(
                  'Blocked AI auto-resume: decision failed cryptographic PQ verification',
                  {
                    description: `${verification.reason} Review the decision in Harpia Hub Collab and click "Send to AI" manually if you trust it.`
                  }
                )
                return
              }

              await runtimeClient.agentSessions.sendTurn({
                sessionId: event.linkedSessionId!,
                text: verification.promptText
              })
              await useTeamCollabStore.getState().markDecisionResumed(event.decisionId)
              toast.info(
                `AI agent resumed with ${event.answeredByName}'s PQ-verified decision`,
                {
                  description: chosen
                }
              )
            }
            void verifyAndResume().catch((err) => {
              resumedDecisionIdsRef.current.delete(event.decisionId)
              toast.error(
                err instanceof Error ? err.message : 'Could not auto-resume AI chat session'
              )
            })
          }
        }
      }
    }

    const unsubHub = subscribeHarpiaHubEvents(handleCollabEvent)
    const transport = resolveCollabTransport()
    const unsubs: Array<() => void> = [unsubHub]
    if (transport?.subscribe) {
      unsubs.push(transport.subscribe('collab.member.changed', handleCollabEvent))
      unsubs.push(transport.subscribe('collab.topic.changed', handleCollabEvent))
      unsubs.push(transport.subscribe('collab.message.created', handleCollabEvent))
      unsubs.push(transport.subscribe('collab.decision.answered', handleCollabEvent))
      unsubs.push(transport.subscribe('collab.annotation.changed', handleCollabEvent))
      unsubs.push(transport.subscribe('studio.draft.created', handleCollabEvent))
      unsubs.push(transport.subscribe('studio.draft.changed', handleCollabEvent))
    }

    return () => {
      for (const unsub of unsubs) unsub()
    }
  }, [])

  return (
    <>
      <HarpiaHubModal />
      <TeamArtifactDecisionModal />
      <SendToTeamDialog />
    </>
  )
}
