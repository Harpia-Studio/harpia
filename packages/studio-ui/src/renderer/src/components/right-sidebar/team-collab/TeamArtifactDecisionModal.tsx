import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Layers,
  Lock,
  MessageSquarePlus,
  MessagesSquare,
  Monitor,
  MousePointer2,
  RefreshCw,
  RotateCcw,
  Send,
  Smartphone,
  Sparkles,
  SquareDashedMousePointer,
  Tablet,
  Trash2,
  X
} from 'lucide-react'
import { toast } from 'sonner'
import type { CollabAnnotationRecord, CollabMessageRecord } from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import {
  detectStudioArtifactKind,
  extractUiExploreVariants,
  formatDesignFeedbackPrompt,
  getCachedStagedPreviewUrl,
  getDistinctVariantOptions,
  getSessionBridgeToken,
  prestageArtifactPreview,
  stagePreviewHtmlCached,
  withInteractiveVariantBridge
} from '@/store/collab/ui-explore-parser'
import { getActiveHarpiaRuntimeClient } from '../../../../../bridge/install-harpia-api'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'
import { TeamDecisionCard } from './TeamDecisionCard'

type InteractionMode = 'interact' | 'annotate'
type ViewportPreset = 'desktop' | 'tablet' | 'mobile'
type RailTab = 'review' | 'notes'

interface DraftSelection {
  kind: 'region' | 'pin'
  x: number
  y: number
  width: number
  height: number
  domSelector: string | null
  elementText: string | null
  inspecting: boolean
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0
  return Math.max(0, Math.min(1, val))
}

const EMPTY_MESSAGES: CollabMessageRecord[] = []
const EMPTY_ANNOTATIONS: CollabAnnotationRecord[] = []

export function TeamArtifactDecisionModal(): React.JSX.Element | null {
  const transport = useHarpiaTransport()
  const viewerState = useTeamCollabStore((s) => s.viewerState)
  const topics = useTeamCollabStore((s) => s.topics)
  const members = useTeamCollabStore((s) => s.members)
  const drafts = useTeamCollabStore((s) => s.drafts)
  const activeTopicMessages = useTeamCollabStore((s) =>
    s.viewerState?.mode === 'team'
      ? (s.messagesByTopic[s.viewerState.topicId] ?? EMPTY_MESSAGES)
      : EMPTY_MESSAGES
  )
  const activeMessageAnnotations = useTeamCollabStore((s) =>
    s.viewerState?.mode === 'team'
      ? (s.annotationsByMessage[s.viewerState.message.id] ?? EMPTY_ANNOTATIONS)
      : EMPTY_ANNOTATIONS
  )
  const openArtifactViewer = useTeamCollabStore((s) => s.openArtifactViewer)
  const openDraftViewer = useTeamCollabStore((s) => s.openDraftViewer)
  const openShareModal = useTeamCollabStore((s) => s.openShareModal)
  const closeArtifactViewer = useTeamCollabStore((s) => s.closeArtifactViewer)
  const createAnnotation = useTeamCollabStore((s) => s.createAnnotation)
  const updateAnnotation = useTeamCollabStore((s) => s.updateAnnotation)
  const deleteAnnotation = useTeamCollabStore((s) => s.deleteAnnotation)
  const updateDraftAnnotations = useTeamCollabStore((s) => s.updateDraftAnnotations)
  const markDecisionResumed = useTeamCollabStore((s) => s.markDecisionResumed)

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const stageSurfaceRef = useRef<HTMLDivElement | null>(null)
  const dragBoxRef = useRef<HTMLDivElement | null>(null)
  const dragRafRef = useRef<number | null>(null)
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null)
  const pendingInspectReqIdRef = useRef<string | null>(null)

  const bridgeToken = getSessionBridgeToken()
  const [activeVariant, setActiveVariant] = useState<number | null>(
    viewerState?.initialVariant ?? null
  )
  const [mode, setMode] = useState<InteractionMode>('interact')
  const [viewport, setViewport] = useState<ViewportPreset>('desktop')
  const [showPins, setShowPins] = useState(true)
  const [railTab, setRailTab] = useState<RailTab>('review')
  const [notesFilter, setNotesFilter] = useState<'open' | 'all'>('open')
  const [onlyActiveVariantNotes, setOnlyActiveVariantNotes] = useState(false)
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null)

  // Draft selection state (active rubber-band box is driven via dragBoxRef for 120fps zero-rerender drag)
  const [draftSelection, setDraftSelection] = useState<DraftSelection | null>(null)
  const [draftComment, setDraftComment] = useState('')
  const [savingNote, setSavingNote] = useState(false)

  // Co-working with AI panel state
  const [excludedNoteIds, setExcludedNoteIds] = useState<Record<string, boolean>>({})
  const [extraAiDirection, setExtraAiDirection] = useState('')
  const [selectedAiSessionId, setSelectedAiSessionId] = useState<string>('')
  const [sendingToAi, setSendingToAi] = useState<'revise' | 'implement' | null>(null)
  const [artifactScriptError, setArtifactScriptError] = useState<string | null>(null)

  const isDraftMode = viewerState?.mode === 'draft'
  const teamViewer = viewerState?.mode === 'team' ? viewerState : null

  const activeDraft = useMemo(() => {
    if (viewerState?.mode !== 'draft') return null
    return drafts.find((d) => d.id === viewerState.draftId) ?? null
  }, [viewerState, drafts])

  const teamAttachment = useMemo(() => {
    if (!teamViewer) return null
    return (
      teamViewer.message.attachments.find((a) => a.id === teamViewer.attachmentId) ??
      teamViewer.message.attachments.find(
        (a) => a.kind === 'html-artifact' || a.kind === 'image'
      ) ??
      null
    )
  }, [teamViewer])

  const attachment = useMemo(() => {
    if (teamAttachment) {
      return {
        id: teamAttachment.id,
        kind: teamAttachment.kind,
        title: teamAttachment.title,
        content: teamAttachment.content ?? null,
        url: teamAttachment.url ?? null,
        sourcePath: teamAttachment.sourcePath ?? null
      }
    }
    if (activeDraft) {
      return {
        id: activeDraft.id,
        kind: activeDraft.html ? ('html-artifact' as const) : ('image' as const),
        title: activeDraft.title,
        content: activeDraft.html ?? activeDraft.imageDataUrl ?? null,
        url: activeDraft.imageDataUrl ?? null,
        sourcePath: activeDraft.sourcePath ?? null
      }
    }
    return null
  }, [teamAttachment, activeDraft])

  const topic = useMemo(
    () => (teamViewer ? topics.find((t) => t.id === teamViewer.topicId) ?? null : null),
    [topics, teamViewer]
  )

  const artifactRounds = useMemo(() => {
    if (teamViewer) {
      const rounds: Array<{
        key: string
        roundNumber: number
        title: string
        htmlContent: string | null
        isCurrent: boolean
        onOpen: () => void
      }> = []
      for (const msg of activeTopicMessages) {
        for (const att of msg.attachments) {
          if (att.kind === 'html-artifact' || att.kind === 'image') {
            const roundNumber = rounds.length + 1
            rounds.push({
              key: `${msg.id}-${att.id}`,
              roundNumber,
              title: att.title,
              htmlContent: att.kind === 'html-artifact' ? (att.content ?? null) : null,
              isCurrent: msg.id === teamViewer.message.id && att.id === attachment?.id,
              onOpen: () => openArtifactViewer(teamViewer.topicId, msg, att.id, activeVariant)
            })
          }
        }
      }
      return rounds
    }
    if (activeDraft) {
      return drafts
        .filter((d) => d.groupKey === activeDraft.groupKey)
        .sort((a, b) => a.roundNumber - b.roundNumber)
        .map((d) => ({
          key: d.id,
          roundNumber: d.roundNumber,
          title: d.title,
          htmlContent: d.html ?? null,
          isCurrent: d.id === activeDraft.id,
          onOpen: () => openDraftViewer(d.id, activeVariant)
        }))
    }
    return []
  }, [
    teamViewer,
    activeTopicMessages,
    attachment?.id,
    activeDraft,
    drafts,
    openArtifactViewer,
    openDraftViewer,
    activeVariant
  ])

  const allMessageAnnotations = useMemo(() => {
    if (!viewerState || !attachment) return EMPTY_ANNOTATIONS
    if (viewerState.mode === 'draft') {
      return activeDraft?.annotations ?? EMPTY_ANNOTATIONS
    }
    return activeMessageAnnotations.filter((a) => a.attachmentId === attachment.id)
  }, [activeMessageAnnotations, viewerState, attachment, activeDraft])

  const openAnnotations = useMemo(
    () => allMessageAnnotations.filter((a) => a.status === 'open'),
    [allMessageAnnotations]
  )

  const visibleCanvasAnnotations = useMemo(() => {
    if (!showPins) return []
    return allMessageAnnotations.filter((a) => {
      if (notesFilter === 'open' && a.status !== 'open') return false
      if (
        onlyActiveVariantNotes &&
        typeof activeVariant === 'number' &&
        typeof a.variantIndex === 'number' &&
        a.variantIndex !== activeVariant
      ) {
        return false
      }
      return true
    })
  }, [allMessageAnnotations, showPins, notesFilter, onlyActiveVariantNotes, activeVariant])

  const visibleRailAnnotations = useMemo(() => {
    return allMessageAnnotations.filter((a) => {
      if (notesFilter === 'open' && a.status !== 'open') return false
      if (
        onlyActiveVariantNotes &&
        typeof activeVariant === 'number' &&
        typeof a.variantIndex === 'number' &&
        a.variantIndex !== activeVariant
      ) {
        return false
      }
      return true
    })
  }, [allMessageAnnotations, notesFilter, onlyActiveVariantNotes, activeVariant])

  const viewerKey =
    viewerState?.mode === 'draft'
      ? `draft:${viewerState.draftId}`
      : viewerState?.mode === 'team'
        ? `team:${viewerState.message.id}:${viewerState.attachmentId}`
        : ''

  useEffect(() => {
    setActiveVariant(viewerState?.initialVariant ?? null)
    setMode('interact')
    setDraftSelection(null)
    setDraftComment('')
    setSelectedAnnotationId(null)
    setExcludedNoteIds({})
    setArtifactScriptError(null)
    setRailTab('review')
  }, [viewerKey, viewerState?.initialVariant])

  // Listen for authenticated postMessage events from our sandboxed artifact bridge.
  useEffect(() => {
    if (!viewerState) return
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== iframeRef.current?.contentWindow) return
      const data = event.data as Record<string, unknown> | null
      if (!data || typeof data !== 'object') return
      if (data.bridgeToken !== bridgeToken) return

      if (data.type === 'harpia:artifact-error') {
        const msg = typeof data.message === 'string' ? data.message : 'Preview script error'
        const line = typeof data.line === 'number' && data.line > 0 ? ` (line ${data.line})` : ''
        setArtifactScriptError(`${msg}${line}`)
        return
      }
      if (data.type === 'harpia:variant-changed') {
        const v = Number(data.variant)
        if (Number.isInteger(v) && v >= 0 && v <= 9) {
          setActiveVariant(v)
        }
        return
      }
      if (data.type === 'harpia:inspect-result') {
        if (pendingInspectReqIdRef.current && data.reqId !== pendingInspectReqIdRef.current) {
          return
        }
        const domSelector =
          typeof data.domSelector === 'string' && data.domSelector.trim()
            ? data.domSelector.trim()
            : null
        const elementText =
          typeof data.elementText === 'string' && data.elementText.trim()
            ? data.elementText.trim()
            : null
        setDraftSelection((prev) =>
          prev
            ? {
                ...prev,
                domSelector,
                elementText,
                inspecting: false
              }
            : null
        )
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [viewerState, bridgeToken])

  // Keyboard shortcuts: Escape closes popover/modal, I = Interact, A = Select Area.
  useEffect(() => {
    if (!viewerState) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (draftSelection) {
          setDraftSelection(null)
          setDraftComment('')
          return
        }
        closeArtifactViewer()
        return
      }
      const target = event.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase() ?? ''
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        if (event.key.toLowerCase() === 'i') {
          setMode('interact')
        } else if (event.key.toLowerCase() === 'a') {
          setMode('annotate')
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [viewerState, draftSelection, closeArtifactViewer])

  const distinctVariantOptions = useMemo(() => {
    const fromDecision = getDistinctVariantOptions(teamViewer?.message.decision?.options)
    if (fromDecision.length >= 2) return fromDecision
    if (attachment?.kind === 'html-artifact' && attachment.content) {
      const extracted = extractUiExploreVariants(attachment.content, { includeBaseline: true })
      if (extracted.length >= 2) {
        return extracted.map((o, idx) => ({
          id: o.id ?? `variant-${o.variantIndex ?? idx + 1}`,
          label: o.label,
          description: o.description ?? null,
          variantIndex: o.variantIndex ?? idx + 1
        }))
      }
    }
    return []
  }, [teamViewer?.message.decision?.options, attachment?.kind, attachment?.content])

  const bridgedHtml = useMemo(() => {
    if (!attachment || attachment.kind !== 'html-artifact' || !attachment.content) {
      return ''
    }
    const kind = detectStudioArtifactKind(attachment.content)
    const effectiveInit =
      distinctVariantOptions.length >= 2 || kind === 'ui-explore'
        ? viewerState?.initialVariant ?? 1
        : null
    return withInteractiveVariantBridge(attachment.content, effectiveInit, bridgeToken)
  }, [attachment, distinctVariantOptions.length, viewerState?.initialVariant, bridgeToken])

  const [stagedPreviewUrl, setStagedPreviewUrl] = useState<string | null>(() =>
    bridgedHtml ? getCachedStagedPreviewUrl(bridgedHtml) : null
  )
  const [stagingPreview, setStagingPreview] = useState(false)

  useEffect(() => {
    if (!bridgedHtml || !transport) {
      setStagedPreviewUrl(null)
      setStagingPreview(false)
      return
    }
    const cached = getCachedStagedPreviewUrl(bridgedHtml)
    if (cached) {
      setStagedPreviewUrl(cached)
      setStagingPreview(false)
      return
    }
    let cancelled = false
    setStagingPreview(true)
    setStagedPreviewUrl(null)
    void stagePreviewHtmlCached(transport, bridgedHtml)
      .then((url) => {
        if (!cancelled) {
          setStagedPreviewUrl(url)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setStagingPreview(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [bridgedHtml, transport])

  // Cleanup any pending rAF on unmount.
  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current)
      }
    }
  }, [])

  const srcDoc = bridgedHtml

  const selectVariant = useCallback((variantIndex: number): void => {
    setActiveVariant(variantIndex)
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'harpia:select-variant', variant: variantIndex },
      '*'
    )
  }, [])

  const requestDomInspection = useCallback(
    (xRatio: number, yRatio: number, wRatio: number, hRatio: number): void => {
      if (attachment?.kind !== 'html-artifact' || !iframeRef.current?.contentWindow) {
        setDraftSelection((prev) => (prev ? { ...prev, inspecting: false } : null))
        return
      }
      const reqId = `insp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
      pendingInspectReqIdRef.current = reqId
      iframeRef.current.contentWindow.postMessage(
        {
          type: 'harpia:inspect-rect',
          reqId,
          xRatio: xRatio + wRatio / 2,
          yRatio: yRatio + hRatio / 2,
          wRatio,
          hRatio
        },
        '*'
      )
      window.setTimeout(() => {
        setDraftSelection((prev) => (prev && prev.inspecting ? { ...prev, inspecting: false } : prev))
      }, 350)
    },
    [attachment?.kind]
  )

  if (!viewerState || !attachment) return null

  const decision = teamViewer?.message.decision ?? null
  const variantOptions = distinctVariantOptions
  const activeVariantLabel =
    variantOptions.find((o) => o.variantIndex === activeVariant)?.label ?? null
  const liveSessions = getActiveHarpiaRuntimeClient()?.agentSessions.listLiveSessions() ?? []
  const selfMember = members.find((m) => m.isSelf) ?? null

  const getRelativePoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = stageSurfaceRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height)
    }
  }

  const updateDragBoxVisual = (
    rect: { x: number; y: number; width: number; height: number } | null
  ): void => {
    const el = dragBoxRef.current
    if (!el) return
    if (!rect) {
      el.style.display = 'none'
      return
    }
    el.style.display = 'block'
    el.style.left = `${rect.x * 100}%`
    el.style.top = `${rect.y * 100}%`
    el.style.width = `${rect.width * 100}%`
    el.style.height = `${rect.height * 100}%`
  }

  const handleOverlayPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (mode !== 'annotate' || e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    const pt = getRelativePoint(e.clientX, e.clientY)
    if (!pt) return
    dragOriginRef.current = pt
    setDraftSelection(null)
    setDraftComment('')
    updateDragBoxVisual({ x: pt.x, y: pt.y, width: 0, height: 0 })
  }

  const handleOverlayPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragOriginRef.current) return
    const clientX = e.clientX
    const clientY = e.clientY
    if (dragRafRef.current !== null) return
    dragRafRef.current = requestAnimationFrame(() => {
      dragRafRef.current = null
      const start = dragOriginRef.current
      if (!start) return
      const pt = getRelativePoint(clientX, clientY)
      if (!pt) return
      updateDragBoxVisual({
        x: Math.min(start.x, pt.x),
        y: Math.min(start.y, pt.y),
        width: Math.abs(pt.x - start.x),
        height: Math.abs(pt.y - start.y)
      })
    })
  }

  const handleOverlayPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!dragOriginRef.current) return
    const start = dragOriginRef.current
    dragOriginRef.current = null
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = null
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const pt = getRelativePoint(e.clientX, e.clientY) ?? start
    const x = Math.min(start.x, pt.x)
    const y = Math.min(start.y, pt.y)
    const width = Math.abs(pt.x - start.x)
    const height = Math.abs(pt.y - start.y)
    updateDragBoxVisual(null)

    const isRegion = width >= 0.015 || height >= 0.015
    const finalSelection: DraftSelection = {
      kind: isRegion ? 'region' : 'pin',
      x: isRegion ? x : pt.x,
      y: isRegion ? y : pt.y,
      width: isRegion ? width : 0,
      height: isRegion ? height : 0,
      domSelector: null,
      elementText: null,
      inspecting: attachment.kind === 'html-artifact'
    }
    setDraftSelection(finalSelection)
    requestDomInspection(
      finalSelection.x,
      finalSelection.y,
      finalSelection.width,
      finalSelection.height
    )
  }

  const handleSaveAnnotation = async (): Promise<void> => {
    if (!draftSelection || !draftComment.trim()) return
    setSavingNote(true)
    try {
      if (isDraftMode && activeDraft) {
        const now = Date.now()
        const nextNum =
          activeDraft.annotations.reduce((max, a) => Math.max(max, a.number), 0) + 1
        const created: CollabAnnotationRecord = {
          id: `da_${now}_${Math.random().toString(16).slice(2, 8)}`,
          topicId: `draft:${activeDraft.groupKey}`,
          messageId: activeDraft.id,
          attachmentId: activeDraft.id,
          number: nextNum,
          kind: draftSelection.kind,
          variantIndex: activeVariant,
          variantLabel: activeVariantLabel,
          viewportPreset: viewport,
          x: draftSelection.x,
          y: draftSelection.y,
          width: draftSelection.width,
          height: draftSelection.height,
          domSelector: draftSelection.domSelector,
          elementTag: null,
          elementText: draftSelection.elementText,
          comment: draftComment.trim(),
          authorMemberId: selfMember?.id ?? 'self',
          authorName: selfMember?.name ?? 'You',
          status: 'open',
          resolvedByName: null,
          resolvedAtMs: null,
          createdAtMs: now,
          updatedAtMs: now
        }
        await updateDraftAnnotations(activeDraft.id, [...activeDraft.annotations, created])
        setDraftSelection(null)
        setDraftComment('')
        setSelectedAnnotationId(created.id)
        toast.success(`Added private area note #${created.number}`)
      } else if (teamViewer) {
        const created = await createAnnotation({
          topicId: teamViewer.topicId,
          messageId: teamViewer.message.id,
          attachmentId: attachment.id,
          kind: draftSelection.kind,
          x: draftSelection.x,
          y: draftSelection.y,
          width: draftSelection.width,
          height: draftSelection.height,
          variantIndex: activeVariant,
          variantLabel: activeVariantLabel,
          viewportPreset: viewport,
          domSelector: draftSelection.domSelector,
          elementText: draftSelection.elementText,
          comment: draftComment.trim(),
          authorMemberId: null,
          authorName: null
        })
        if (created) {
          setDraftSelection(null)
          setDraftComment('')
          setSelectedAnnotationId(created.id)
          setRailTab('notes')
          toast.success(`Added area note #${created.number}`)
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save area note')
    } finally {
      setSavingNote(false)
    }
  }

  const handleFocusAnnotation = (ann: CollabAnnotationRecord): void => {
    setSelectedAnnotationId(ann.id)
    setShowPins(true)
    if (typeof ann.variantIndex === 'number' && ann.variantIndex !== activeVariant) {
      selectVariant(ann.variantIndex)
    }
    if (
      ann.viewportPreset === 'desktop' ||
      ann.viewportPreset === 'tablet' ||
      ann.viewportPreset === 'mobile'
    ) {
      setViewport(ann.viewportPreset)
    }
  }

  const handleToggleResolveAnnotation = async (ann: CollabAnnotationRecord): Promise<void> => {
    try {
      const nextStatus = ann.status === 'resolved' ? 'open' : 'resolved'
      if (isDraftMode && activeDraft) {
        const now = Date.now()
        const nextList = activeDraft.annotations.map((item) =>
          item.id === ann.id
            ? {
                ...item,
                status: nextStatus as 'open' | 'resolved',
                resolvedByName: nextStatus === 'resolved' ? (selfMember?.name ?? 'You') : null,
                resolvedAtMs: nextStatus === 'resolved' ? now : null,
                updatedAtMs: now
              }
            : item
        )
        await updateDraftAnnotations(activeDraft.id, nextList)
        return
      }
      await updateAnnotation({
        id: ann.id,
        comment: null,
        status: nextStatus,
        resolvedByName: null
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update note status')
    }
  }

  const handleDeleteAnnotation = async (ann: CollabAnnotationRecord): Promise<void> => {
    try {
      if (isDraftMode && activeDraft) {
        const nextList = activeDraft.annotations.filter((item) => item.id !== ann.id)
        await updateDraftAnnotations(activeDraft.id, nextList)
        if (selectedAnnotationId === ann.id) {
          setSelectedAnnotationId(null)
        }
        return
      }
      if (teamViewer) {
        await deleteAnnotation(ann.id, teamViewer.message.id)
        if (selectedAnnotationId === ann.id) {
          setSelectedAnnotationId(null)
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete note')
    }
  }

  const selectedNotesForAi = openAnnotations.filter((a) => !excludedNoteIds[a.id])

  const resolveAiTargetSessionId = (): string | null => {
    const runtimeClient = getActiveHarpiaRuntimeClient()
    if (!runtimeClient) return null
    if (selectedAiSessionId && runtimeClient.agentSessions.hasSession(selectedAiSessionId)) {
      return selectedAiSessionId
    }
    const candidateSession =
      decision?.linkedSessionId ?? topic?.linkedSessionId ?? activeDraft?.linkedSessionId ?? null
    if (candidateSession && runtimeClient.agentSessions.hasSession(candidateSession)) {
      return candidateSession
    }
    return runtimeClient.agentSessions.listLiveSessions()[0]?.sessionId ?? null
  }

  const handleWorkWithAi = async (aiMode: 'revise' | 'implement'): Promise<void> => {
    const runtimeClient = getActiveHarpiaRuntimeClient()
    if (!runtimeClient) {
      toast.error('No active AI runtime available')
      return
    }
    const targetSessionId = resolveAiTargetSessionId()
    if (!targetSessionId) {
      toast.error('Open an AI chat session first to work on this design')
      return
    }
    if (
      isDraftMode &&
      aiMode === 'revise' &&
      selectedNotesForAi.length === 0 &&
      !extraAiDirection.trim()
    ) {
      toast.error('Drop an area note or write what you want the AI to refine first')
      return
    }
    const artKind = detectStudioArtifactKind(attachment.content)
    const isDbArtifact = artKind === 'db-diagram' || artKind === 'db-diff'
    const prompt = formatDesignFeedbackPrompt({
      topicTitle: isDraftMode
        ? (activeDraft?.title ?? attachment.title)
        : (topic?.title ?? 'Design Review'),
      artifactTitle: attachment.title,
      artifactKind: isDbArtifact ? 'db' : 'ui',
      decision,
      annotations: selectedNotesForAi,
      mode: aiMode,
      extraDirection: extraAiDirection,
      isPrivateDraft: isDraftMode,
      roundNumber: activeDraft?.roundNumber,
      sourcePath: attachment.sourcePath
    })
    setSendingToAi(aiMode)
    try {
      await runtimeClient.agentSessions.sendTurn({
        sessionId: targetSessionId,
        text: prompt
      })
      if (decision && decision.status === 'answered' && !decision.agentResumed) {
        await markDecisionResumed(decision.id)
      }
      setExtraAiDirection('')
      toast.success(
        isDraftMode
          ? aiMode === 'revise'
            ? `Sent refinement to AI - Round R${(activeDraft?.roundNumber ?? 1) + 1} will appear right here when ready`
            : 'Sent design to AI to implement in production code'
          : isDbArtifact
            ? aiMode === 'revise'
              ? 'Sent schema notes to AI to revise Database Diagram'
              : 'Sent approved schema to AI to generate migrations & entities'
            : aiMode === 'revise'
              ? 'Sent feedback to AI to generate Next Round (UI Explore)'
              : 'Sent approved feedback to AI to implement in code'
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send feedback to AI')
    } finally {
      setSendingToAi(null)
    }
  }

  const handleCopyAiBrief = async (): Promise<void> => {
    const artKind = detectStudioArtifactKind(attachment.content)
    const brief = formatDesignFeedbackPrompt({
      topicTitle: isDraftMode
        ? (activeDraft?.title ?? attachment.title)
        : (topic?.title ?? 'Design Review'),
      artifactTitle: attachment.title,
      artifactKind: artKind === 'db-diagram' || artKind === 'db-diff' ? 'db' : 'ui',
      decision,
      annotations: selectedNotesForAi,
      mode: isDraftMode ? 'revise' : decision?.verdict === 'revise' ? 'revise' : 'implement',
      extraDirection: extraAiDirection,
      isPrivateDraft: isDraftMode,
      roundNumber: activeDraft?.roundNumber,
      sourcePath: attachment.sourcePath
    })
    try {
      await navigator.clipboard.writeText(brief)
      toast.success('AI feedback brief copied to clipboard')
    } catch {
      toast.error('Clipboard access unavailable')
    }
  }

  const handleSendDraftToTeam = (): void => {
    if (!activeDraft || !attachment) return
    const html = attachment.kind === 'html-artifact' ? (attachment.content ?? '') : ''
    const detectedOptions = html ? extractUiExploreVariants(html, { includeBaseline: false }) : []
    const artKind = detectStudioArtifactKind(html)
    const isDb = artKind === 'db-diagram' || artKind === 'db-diff'
    openShareModal({
      sourceLabel: activeDraft.title,
      sourceDraftId: activeDraft.id,
      body: isDb
        ? `Please review the database schema "${activeDraft.title}" and drop notes on any table or column before we generate migrations.`
        : detectedOptions.length >= 2
          ? `Please review "${activeDraft.title}" and pick the direction we should build (use Select Area to pin specific tweaks).`
          : `Please review "${activeDraft.title}" in Spatial Review and approve or drop area notes for revisions.`,
      attachments: [
        {
          kind: attachment.kind,
          title: activeDraft.title,
          mimeType: attachment.kind === 'html-artifact' ? 'text/html' : 'image/png',
          url: attachment.kind === 'image' ? (attachment.url ?? null) : null,
          artifactId: null,
          content: attachment.content,
          sourcePath: activeDraft.sourcePath ?? null
        }
      ],
      suggestedQuestion:
        detectedOptions.length >= 2
          ? `Which direction from "${activeDraft.title}" should we build?`
          : isDb
            ? `Approve database schema "${activeDraft.title}" or request table/column changes?`
            : `Review "${activeDraft.title}" - approve as-is or request changes with area notes?`,
      suggestedOptions:
        detectedOptions.length >= 2
          ? detectedOptions
          : isDb
            ? [
                {
                  id: 'approve-schema',
                  label: 'Approve schema & generate migration',
                  description: 'Ready to implement entities and migrations',
                  variantIndex: null
                },
                {
                  id: 'revise-schema',
                  label: 'Revise schema (see area notes)',
                  description: 'Iterate on schema diagram before migration',
                  variantIndex: null
                }
              ]
            : [
                {
                  id: 'approve',
                  label: 'Looks great (Approve)',
                  description: 'Ready to implement as shown',
                  variantIndex: null
                },
                {
                  id: 'revise',
                  label: 'Needs changes (see area notes)',
                  description: 'Generate next iteration addressing spatial notes',
                  variantIndex: null
                }
              ],
      linkedSessionId: resolveAiTargetSessionId(),
      defaultAutoResume: true
    })
  }

  const artifactKind = detectStudioArtifactKind(attachment.content)
  const isDbArtifact = artifactKind === 'db-diagram' || artifactKind === 'db-diff'

  const viewportFrameClass =
    !isDbArtifact && viewport === 'mobile'
      ? 'h-[760px] max-h-full w-[390px] rounded-[28px] border-[6px] border-[#252A36] shadow-2xl'
      : !isDbArtifact && viewport === 'tablet'
        ? 'h-full w-[768px] max-w-full rounded-xl border border-border shadow-xl'
        : 'h-full w-full'

  const popoverLeftPct = draftSelection
    ? Math.min(68, Math.max(4, (draftSelection.x + draftSelection.width) * 100))
    : 10
  const popoverTopPct = draftSelection
    ? Math.min(70, Math.max(6, draftSelection.y * 100))
    : 10

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={attachment.title}
      onClick={closeArtifactViewer}
    >
      <div
        className="flex h-[92vh] w-[96vw] max-w-[1600px] flex-col overflow-hidden rounded-xl border border-border bg-[#0F1115] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Review Studio Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[#151820] px-3.5 py-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <Layers className="size-4 shrink-0 text-[#D9531E]" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <p className="truncate text-sm font-semibold text-foreground">{attachment.title}</p>
                {isDraftMode ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                    <Lock className="size-2.5" />
                    {activeDraft?.sharedTopicId ? 'Draft (Shared)' : 'Private Draft'}
                  </span>
                ) : null}
                {artifactRounds.length > 1 ? (
                  <div className="flex items-center gap-0.5 rounded-md border border-border/80 bg-[#0F1115] p-0.5">
                    {artifactRounds.map((r) => (
                      <button
                        key={r.key}
                        type="button"
                        onMouseEnter={() => {
                          if (r.htmlContent) {
                            prestageArtifactPreview(transport, r.htmlContent, activeVariant)
                          }
                        }}
                        onClick={r.onOpen}
                        title={r.title}
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors',
                          r.isCurrent
                            ? 'bg-[#D9531E] text-white'
                            : 'text-muted-foreground hover:text-foreground'
                        )}
                      >
                        R{r.roundNumber}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              {topic && teamViewer ? (
                <p className="truncate text-[11px] text-muted-foreground">
                  Topic: {topic.title} · Shared by {teamViewer.message.senderName}
                </p>
              ) : isDraftMode ? (
                <p className="truncate text-[11px] text-muted-foreground">
                  Design Workbench · Only visible to you until you send to Team
                </p>
              ) : null}
            </div>
          </div>

          {/* Center Controls: Variant Switcher + Viewport + Mode Toggle */}
          <div className="flex flex-wrap items-center gap-2">
            {variantOptions.length > 0 ? (
              <div className="flex items-center gap-1 rounded-lg border border-border/80 bg-[#0F1115] p-1">
                {variantOptions.map((opt) => {
                  const vIdx = opt.variantIndex ?? 1
                  const isActive = activeVariant === vIdx
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => selectVariant(vIdx)}
                      className={cn(
                        'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                        isActive
                          ? 'bg-[#D9531E] text-white'
                          : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                      )}
                    >
                      {vIdx}. {opt.label}
                    </button>
                  )
                })}
              </div>
            ) : null}

            {/* Viewport Switcher (hidden for full-canvas DB ERDs) */}
            {!isDbArtifact ? (
              <div
                className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-[#0F1115] p-1"
                role="group"
                aria-label="Viewport size"
              >
                {(
                  [
                    { id: 'desktop', icon: Monitor, label: 'Desktop' },
                    { id: 'tablet', icon: Tablet, label: 'Tablet (768px)' },
                    { id: 'mobile', icon: Smartphone, label: 'Mobile (390px)' }
                  ] as const
                ).map(({ id, icon: Icon, label }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setViewport(id)}
                    title={label}
                    className={cn(
                      'flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                      viewport === id
                        ? 'bg-accent text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <Icon className="size-3.5" />
                    <span className="hidden xl:inline">{id === 'desktop' ? 'Desktop' : id === 'tablet' ? 'Tablet' : 'Mobile'}</span>
                  </button>
                ))}
              </div>
            ) : (
              <span className="rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-sky-300">
                {artifactKind === 'db-diff' ? 'DB Before / After Diff' : 'Database ERD'}
              </span>
            )}

            {/* Interact vs Select Area Mode */}
            <div
              className="flex items-center gap-0.5 rounded-lg border border-border/80 bg-[#0F1115] p-1"
              role="group"
              aria-label="Review tool mode"
            >
              <button
                type="button"
                onClick={() => {
                  setMode('interact')
                  setDraftSelection(null)
                }}
                title="Interact with UI (Shortcut: I)"
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  mode === 'interact'
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <MousePointer2 className="size-3.5" />
                <span>Interact</span>
                <kbd className="rounded bg-background/80 px-1 text-[9px] text-muted-foreground">I</kbd>
              </button>
              <button
                type="button"
                onClick={() => setMode('annotate')}
                title="Select an area or drop a pin to comment (Shortcut: A)"
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors',
                  mode === 'annotate'
                    ? 'bg-[#D9531E] text-white'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                )}
              >
                <SquareDashedMousePointer className="size-3.5" />
                <span>Select Area</span>
                <kbd
                  className={cn(
                    'rounded px-1 text-[9px]',
                    mode === 'annotate'
                      ? 'bg-black/25 text-white/90'
                      : 'bg-background/80 text-muted-foreground'
                  )}
                >
                  A
                </kbd>
              </button>
            </div>

            <button
              type="button"
              onClick={() => setShowPins((v) => !v)}
              title={showPins ? 'Hide area markers' : 'Show area markers'}
              className={cn(
                'flex items-center gap-1 rounded-lg border border-border/80 bg-[#0F1115] px-2 py-1.5 text-[11px] font-medium transition-colors',
                showPins ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              {showPins ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
              <span>{openAnnotations.length}</span>
            </button>

            {isDraftMode ? (
              <button
                type="button"
                onClick={handleSendDraftToTeam}
                data-testid="workbench-send-to-team-top"
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#D9531E] px-2.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-95"
              >
                <MessagesSquare className="size-3.5" />
                <span>Send to Team</span>
              </button>
            ) : null}
          </div>

          <button
            type="button"
            onClick={closeArtifactViewer}
            aria-label="Close artifact viewer"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* Mode Hint Strip when Annotating */}
        {mode === 'annotate' ? (
          <div className="flex items-center justify-between border-b border-[#D9531E]/30 bg-[#D9531E]/10 px-4 py-1.5 text-[11px] text-[#FDBA74]">
            <span className="flex items-center gap-1.5">
              <MessageSquarePlus className="size-3.5 shrink-0" />
              <span>
                <strong>Select Area mode:</strong> Drag a box over any UI element (or click to drop a pin) to attach feedback for the team &amp; AI.
              </span>
            </span>
            <button
              type="button"
              onClick={() => setMode('interact')}
              className="rounded border border-[#D9531E]/40 bg-background/60 px-2 py-0.5 text-[10px] font-medium text-foreground hover:bg-background"
            >
              Back to Interact (I)
            </button>
          </div>
        ) : null}

        {/* Main Workspace: Interactive Artifact Stage + Spatial Overlay + Right Rail */}
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="relative flex min-h-[380px] flex-1 items-center justify-center overflow-auto bg-[#090B0F] p-2">
            <div
              ref={stageSurfaceRef}
              className={cn('relative overflow-hidden bg-[#0F1115]', viewportFrameClass)}
            >
              {attachment.kind === 'html-artifact' && srcDoc ? (
                <>
                  {artifactScriptError ? (
                    <div
                      role="alert"
                      className="absolute left-3 right-3 top-3 z-30 flex items-center justify-between gap-2 rounded-lg border border-rose-500/60 bg-rose-950/95 px-3 py-2 text-xs text-rose-100 shadow-lg"
                    >
                      <span className="min-w-0 truncate font-mono">
                        Preview script error: {artifactScriptError}
                      </span>
                      <button
                        type="button"
                        onClick={() => setArtifactScriptError(null)}
                        className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold text-rose-200 hover:bg-rose-800/60"
                      >
                        Dismiss
                      </button>
                    </div>
                  ) : null}
                  {stagingPreview ? (
                    <div className="flex h-full w-full items-center justify-center bg-[#0F1115] text-xs text-muted-foreground">
                      Preparing isolated preview...
                    </div>
                  ) : stagedPreviewUrl ? (
                    <iframe
                      ref={iframeRef}
                      sandbox="allow-scripts allow-forms"
                      src={stagedPreviewUrl}
                      title={attachment.title}
                      className={cn(
                        'h-full w-full border-0 bg-[#0F1115]',
                        mode === 'annotate' && 'pointer-events-none select-none'
                      )}
                    />
                  ) : (
                    <iframe
                      ref={iframeRef}
                      sandbox="allow-scripts allow-forms"
                      srcDoc={srcDoc}
                      title={attachment.title}
                      className={cn(
                        'h-full w-full border-0 bg-[#0F1115]',
                        mode === 'annotate' && 'pointer-events-none select-none'
                      )}
                    />
                  )}
                </>
              ) : attachment.kind === 'image' && (attachment.content || attachment.url) ? (
                <img
                  src={attachment.content ?? attachment.url ?? ''}
                  alt={attachment.title}
                  className="h-full w-full object-contain select-none"
                  draggable={false}
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center p-6 text-sm text-muted-foreground">
                  No inline preview content available for this artifact.
                </div>
              )}

              {/* Spatial Annotation Overlay */}
              <div
                onPointerDown={handleOverlayPointerDown}
                onPointerMove={handleOverlayPointerMove}
                onPointerUp={handleOverlayPointerUp}
                className={cn(
                  'absolute inset-0 z-10',
                  mode === 'annotate'
                    ? 'pointer-events-auto cursor-crosshair'
                    : 'pointer-events-none'
                )}
              >
                {/* Rendered saved annotations */}
                {visibleCanvasAnnotations.map((ann) => {
                  const isSelected = selectedAnnotationId === ann.id
                  const isResolved = ann.status === 'resolved'
                  const isRegion = ann.kind === 'region' && (ann.width > 0 || ann.height > 0)

                  if (isRegion) {
                    return (
                      <div
                        key={ann.id}
                        style={{
                          left: `${ann.x * 100}%`,
                          top: `${ann.y * 100}%`,
                          width: `${ann.width * 100}%`,
                          height: `${ann.height * 100}%`
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedAnnotationId(ann.id)
                          setRailTab('notes')
                        }}
                        title={`#${ann.number} (${ann.authorName}): ${ann.comment}`}
                        className={cn(
                          'pointer-events-auto absolute cursor-pointer rounded-md border-2 transition-all',
                          isResolved
                            ? 'border-emerald-400/70 bg-emerald-500/10'
                            : isSelected
                              ? 'border-[#F97316] bg-[#D9531E]/22 shadow-[0_0_0_3px_rgba(217,83,30,0.35)]'
                              : 'border-[#D9531E]/85 bg-[#D9531E]/12 hover:bg-[#D9531E]/20'
                        )}
                      >
                        <span
                          className={cn(
                            'absolute -top-3 -left-2.5 flex size-6 items-center justify-center rounded-full text-[11px] font-bold text-white shadow-md ring-2 ring-[#0F1115]',
                            isResolved ? 'bg-emerald-600' : 'bg-[#D9531E]'
                          )}
                        >
                          {isResolved ? <Check className="size-3" /> : ann.number}
                        </span>
                      </div>
                    )
                  }

                  return (
                    <button
                      key={ann.id}
                      type="button"
                      style={{
                        left: `${ann.x * 100}%`,
                        top: `${ann.y * 100}%`
                      }}
                      onClick={(e) => {
                        e.stopPropagation()
                        setSelectedAnnotationId(ann.id)
                        setRailTab('notes')
                      }}
                      title={`#${ann.number} (${ann.authorName}): ${ann.comment}`}
                      className={cn(
                        'pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 flex size-7 items-center justify-center rounded-full text-xs font-bold text-white shadow-lg ring-2 ring-[#0F1115] transition-transform hover:scale-110',
                        isResolved ? 'bg-emerald-600' : 'bg-[#D9531E]',
                        isSelected && 'scale-115 ring-[#F97316]'
                      )}
                    >
                      {isResolved ? <Check className="size-3.5" /> : ann.number}
                    </button>
                  )
                })}

                {/* Active drag rubber-band (imperative DOM updates for 120fps zero-rerender drag) */}
                <div
                  ref={dragBoxRef}
                  style={{ display: 'none' }}
                  className="pointer-events-none absolute rounded-md border-2 border-dashed border-[#F97316] bg-[#D9531E]/20 will-change-[left,top,width,height]"
                />

                {/* Draft selection outline + floating comment popover */}
                {draftSelection ? (
                  <>
                    {draftSelection.kind === 'region' ? (
                      <div
                        style={{
                          left: `${draftSelection.x * 100}%`,
                          top: `${draftSelection.y * 100}%`,
                          width: `${draftSelection.width * 100}%`,
                          height: `${draftSelection.height * 100}%`
                        }}
                        className="pointer-events-none absolute rounded-md border-2 border-[#F97316] bg-[#D9531E]/25 shadow-[0_0_0_2px_rgba(249,115,22,0.3)]"
                      />
                    ) : (
                      <span
                        style={{
                          left: `${draftSelection.x * 100}%`,
                          top: `${draftSelection.y * 100}%`
                        }}
                        className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 flex size-7 items-center justify-center rounded-full bg-[#F97316] text-xs font-bold text-white shadow-lg ring-2 ring-white"
                      >
                        +
                      </span>
                    )}

                    <div
                      style={{
                        left: `${popoverLeftPct}%`,
                        top: `${popoverTopPct}%`
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      className="pointer-events-auto absolute z-20 w-72 rounded-xl border border-[#D9531E]/60 bg-[#151820] p-3 text-xs shadow-2xl"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-foreground">
                          {draftSelection.kind === 'region' ? 'Comment on area' : 'Comment on pin'}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setDraftSelection(null)
                            setDraftComment('')
                          }}
                          className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                      {draftSelection.domSelector || draftSelection.elementText ? (
                        <p className="mt-1 truncate rounded bg-background/70 px-2 py-1 font-mono text-[10px] text-muted-foreground">
                          {draftSelection.domSelector ?? ''}
                          {draftSelection.elementText ? ` "${draftSelection.elementText}"` : ''}
                        </p>
                      ) : null}
                      <textarea
                        autoFocus
                        rows={3}
                        value={draftComment}
                        onChange={(e) => setDraftComment(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault()
                            void handleSaveAnnotation()
                          }
                        }}
                        placeholder="What should change here? (Ctrl+Enter to save)"
                        className="mt-2 w-full resize-none rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
                      />
                      <div className="mt-2 flex items-center justify-between gap-2">
                        <span className="text-[10px] text-muted-foreground">
                          {activeVariant ? `V${activeVariant} · ` : ''}
                          {viewport}
                        </span>
                        <button
                          type="button"
                          disabled={savingNote || !draftComment.trim()}
                          onClick={() => void handleSaveAnnotation()}
                          className="inline-flex items-center gap-1 rounded-md bg-[#D9531E] px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                        >
                          <Send className="size-3" />
                          {savingNote ? 'Saving...' : 'Add Note'}
                        </button>
                      </div>
                    </div>
                  </>
                ) : null}
              </div>
            </div>
          </div>

          {/* Right Review & Spatial Notes Rail */}
          <aside className="flex w-full shrink-0 flex-col border-t border-border bg-[#14171F] lg:w-[390px] lg:border-l lg:border-t-0">
            <div className="flex border-b border-border/80 bg-[#11141B] p-1.5">
              <button
                type="button"
                onClick={() => setRailTab('review')}
                className={cn(
                  'flex-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                  railTab === 'review'
                    ? 'bg-[#1D222E] text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {isDraftMode ? 'Work & Refine' : 'Review & Decision'}
              </button>
              <button
                type="button"
                onClick={() => setRailTab('notes')}
                className={cn(
                  'flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                  railTab === 'notes'
                    ? 'bg-[#1D222E] text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <span>Area Notes</span>
                <span
                  className={cn(
                    'rounded-full px-1.5 py-0.2 text-[10px] font-semibold',
                    openAnnotations.length > 0
                      ? 'bg-[#D9531E]/25 text-[#FDBA74]'
                      : 'bg-muted text-muted-foreground'
                  )}
                >
                  {openAnnotations.length}
                </span>
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5 scrollbar-sleek">
              {railTab === 'review' ? (
                <>
                  {teamViewer && teamViewer.message.body.trim() ? (
                    <div className="rounded-lg border border-border/70 bg-background/60 p-3 text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap">
                      {teamViewer.message.body}
                    </div>
                  ) : null}

                  {isDraftMode ? (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.06] p-3 text-[11px] leading-relaxed text-amber-100/90">
                      <p className="font-semibold text-amber-200">Private Design Workbench</p>
                      <p className="mt-0.5 text-amber-100/80">
                        Use <strong>Interact (I)</strong> and <strong>Select Area (A)</strong> to
                        inspect and pin changes for the AI. Nothing is visible to your team until
                        you click <strong>Send to Team</strong>.
                      </p>
                    </div>
                  ) : null}

                  {openAnnotations.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setRailTab('notes')}
                      className="flex items-center justify-between rounded-lg border border-[#D9531E]/40 bg-[#D9531E]/10 px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-[#D9531E]/15"
                    >
                      <span className="flex items-center gap-2 font-medium">
                        <SquareDashedMousePointer className="size-3.5 text-[#F97316]" />
                        {openAnnotations.length} spatial area note
                        {openAnnotations.length === 1 ? '' : 's'} attached
                      </span>
                      <span className="text-[10px] font-semibold text-[#FDBA74]">View -&gt;</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setMode('annotate')}
                      className="flex items-center justify-between rounded-lg border border-dashed border-border/80 bg-background/40 px-3 py-2 text-left text-[11px] text-muted-foreground transition-colors hover:border-[#D9531E]/50 hover:text-foreground"
                    >
                      <span className="flex items-center gap-1.5">
                        <SquareDashedMousePointer className="size-3.5 text-[#F97316]" />
                        Want to mark a specific area? Click Select Area (A)
                      </span>
                    </button>
                  )}

                  {decision ? (
                    <TeamDecisionCard
                      decision={decision}
                      members={members}
                      topicTitle={topic?.title ?? 'Team Topic'}
                      activeVariant={activeVariant}
                      onPreviewVariant={selectVariant}
                      openAnnotationCount={openAnnotations.length}
                    />
                  ) : null}

                  {/* Co-Working with AI on Feedback (Always visible in Private Draft Workbench) */}
                  {isDraftMode || openAnnotations.length > 0 || decision?.status === 'answered' ? (
                    <div className="rounded-xl border border-border/80 bg-[#11141B] p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 font-semibold text-foreground">
                          <Bot className="size-3.5 text-[#F97316]" />
                          {isDraftMode ? 'Refine Design with AI' : 'Work with AI on this Feedback'}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopyAiBrief()}
                          title="Copy structured feedback brief"
                          className="inline-flex items-center gap-1 rounded border border-border bg-background/70 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          <Copy className="size-2.5" />
                          Brief
                        </button>
                      </div>

                      {isDraftMode && liveSessions.length > 0 ? (
                        <div className="mt-2 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                          <span className="shrink-0">AI Session:</span>
                          <select
                            value={selectedAiSessionId || resolveAiTargetSessionId() || ''}
                            onChange={(e) => setSelectedAiSessionId(e.target.value)}
                            className="min-w-0 flex-1 truncate rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-foreground focus:border-[#D9531E] focus:outline-none"
                          >
                            {liveSessions.map((s) => (
                              <option key={s.sessionId} value={s.sessionId}>
                                {s.agent}: {s.conversationName}
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : null}

                      {openAnnotations.length > 0 ? (
                        <div className="mt-2 max-h-36 space-y-1 overflow-y-auto pr-1">
                          {openAnnotations.map((ann) => {
                            const included = !excludedNoteIds[ann.id]
                            return (
                              <label
                                key={ann.id}
                                className="flex cursor-pointer items-start gap-2 rounded-md border border-border/50 bg-background/40 px-2 py-1 text-[11px]"
                              >
                                <input
                                  type="checkbox"
                                  checked={included}
                                  onChange={() =>
                                    setExcludedNoteIds((prev) => ({
                                      ...prev,
                                      [ann.id]: included
                                    }))
                                  }
                                  className="mt-0.5 accent-[#D9531E]"
                                />
                                <span className="min-w-0 flex-1 text-foreground/90">
                                  <strong className="text-[#FDBA74]">#{ann.number}</strong>{' '}
                                  {ann.comment}
                                </span>
                              </label>
                            )
                          })}
                        </div>
                      ) : null}

                      <textarea
                        rows={isDraftMode ? 3 : 2}
                        value={extraAiDirection}
                        onChange={(e) => setExtraAiDirection(e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault()
                            void handleWorkWithAi('revise')
                          }
                        }}
                        placeholder={
                          isDraftMode
                            ? 'Ask AI for changes (e.g. tighten row padding, softer badges)... Ctrl+Enter to send'
                            : 'Add your direction to AI (optional)...'
                        }
                        className="mt-2 w-full resize-none rounded-md border border-border bg-background px-2.5 py-1.5 text-[11px] text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
                      />

                      <div className="mt-2 grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          disabled={sendingToAi !== null}
                          onClick={() => void handleWorkWithAi('revise')}
                          className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#D9531E]/50 bg-[#D9531E]/15 px-2.5 py-1.5 text-[11px] font-semibold text-[#FDBA74] transition-colors hover:bg-[#D9531E]/25 disabled:opacity-50"
                        >
                          <RefreshCw className="size-3" />
                          {sendingToAi === 'revise'
                            ? 'Sending...'
                            : isDbArtifact
                              ? 'Revise Schema'
                              : isDraftMode
                                ? `Refine (R${(activeDraft?.roundNumber ?? 1) + 1})`
                                : 'Iterate (Next Round)'}
                        </button>
                        <button
                          type="button"
                          disabled={sendingToAi !== null}
                          onClick={() => void handleWorkWithAi('implement')}
                          className="inline-flex items-center justify-center gap-1.5 rounded-md bg-accent px-2.5 py-1.5 text-[11px] font-semibold text-foreground transition-colors hover:bg-accent/80 disabled:opacity-50"
                        >
                          <Sparkles className="size-3 text-[#F97316]" />
                          {sendingToAi === 'implement'
                            ? 'Sending...'
                            : isDbArtifact
                              ? 'Generate Migrations'
                              : 'Implement in Code'}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {isDraftMode ? (
                    <div className="rounded-xl border border-[#D9531E]/40 bg-[#D9531E]/[0.07] p-3 text-xs">
                      <p className="font-semibold text-foreground">Ready for teammate feedback?</p>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        Send this refined round to a Harpia Hub Team Topic so your partner can
                        inspect, drop area notes, and vote.
                      </p>
                      <button
                        type="button"
                        onClick={handleSendDraftToTeam}
                        data-testid="workbench-send-to-team-rail"
                        className="mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#D9531E] px-3 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-95"
                      >
                        <MessagesSquare className="size-3.5" />
                        Send to Team for Review
                      </button>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setNotesFilter('open')}
                        className={cn(
                          'rounded-md px-2 py-0.5 text-[11px] font-medium',
                          notesFilter === 'open'
                            ? 'bg-[#D9531E]/20 text-[#FDBA74]'
                            : 'text-muted-foreground hover:text-foreground'
                        )}
                      >
                        Open ({openAnnotations.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setNotesFilter('all')}
                        className={cn(
                          'rounded-md px-2 py-0.5 text-[11px] font-medium',
                          notesFilter === 'all'
                            ? 'bg-[#D9531E]/20 text-[#FDBA74]'
                            : 'text-muted-foreground hover:text-foreground'
                        )}
                      >
                        All ({allMessageAnnotations.length})
                      </button>
                    </div>
                    {variantOptions.length > 0 ? (
                      <label className="flex cursor-pointer items-center gap-1.5 text-[10px] text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={onlyActiveVariantNotes}
                          onChange={(e) => setOnlyActiveVariantNotes(e.target.checked)}
                          className="accent-[#D9531E]"
                        />
                        Current variant only
                      </label>
                    ) : null}
                  </div>

                  {visibleRailAnnotations.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border/80 bg-background/30 p-5 text-center text-xs text-muted-foreground">
                      <SquareDashedMousePointer className="mx-auto mb-2 size-6 text-[#F97316]/80" />
                      <p className="font-medium text-foreground">No area notes yet</p>
                      <p className="mt-1 text-[11px]">
                        Switch to <strong>Select Area (A)</strong> and drag a box over any part of the UI to leave pinpoint feedback.
                      </p>
                      <button
                        type="button"
                        onClick={() => setMode('annotate')}
                        className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-[#D9531E] px-3 py-1.5 text-[11px] font-semibold text-white"
                      >
                        <SquareDashedMousePointer className="size-3.5" />
                        Select Area Now
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {visibleRailAnnotations.map((ann) => {
                        const isSelected = selectedAnnotationId === ann.id
                        const isResolved = ann.status === 'resolved'
                        return (
                          <div
                            key={ann.id}
                            onClick={() => handleFocusAnnotation(ann)}
                            className={cn(
                              'cursor-pointer rounded-lg border p-2.5 text-xs transition-colors',
                              isSelected
                                ? 'border-[#D9531E] bg-[#D9531E]/12'
                                : 'border-border/70 bg-background/50 hover:border-foreground/30'
                            )}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className={cn(
                                    'flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white',
                                    isResolved ? 'bg-emerald-600' : 'bg-[#D9531E]'
                                  )}
                                >
                                  {isResolved ? <Check className="size-3" /> : ann.number}
                                </span>
                                <span className="truncate font-semibold text-foreground">
                                  {ann.authorName}
                                </span>
                                {typeof ann.variantIndex === 'number' ? (
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-[9px] font-medium text-muted-foreground">
                                    V{ann.variantIndex}
                                  </span>
                                ) : null}
                                {ann.viewportPreset ? (
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-[9px] text-muted-foreground">
                                    {ann.viewportPreset}
                                  </span>
                                ) : null}
                              </div>
                              <div
                                className="flex shrink-0 items-center gap-1"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  onClick={() => void handleToggleResolveAnnotation(ann)}
                                  title={isResolved ? 'Reopen note' : 'Mark resolved'}
                                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-emerald-300"
                                >
                                  {isResolved ? (
                                    <RotateCcw className="size-3" />
                                  ) : (
                                    <CheckCircle2 className="size-3" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteAnnotation(ann)}
                                  title="Delete note"
                                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-red-400"
                                >
                                  <Trash2 className="size-3" />
                                </button>
                              </div>
                            </div>
                            {ann.domSelector || ann.elementText ? (
                              <p className="mt-1.5 truncate rounded bg-background/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                {ann.domSelector ?? ''}
                                {ann.elementText ? ` "${ann.elementText}"` : ''}
                              </p>
                            ) : null}
                            <p
                              className={cn(
                                'mt-1.5 whitespace-pre-wrap leading-relaxed',
                                isResolved
                                  ? 'text-muted-foreground line-through'
                                  : 'text-foreground/95'
                              )}
                            >
                              {ann.comment}
                            </p>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          </aside>
        </div>
      </div>
    </div>,
    document.body
  )
}
