import { useEffect, useMemo, useState } from 'react'
import {
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Link2,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  User,
  XCircle
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  CollabDecisionRecord,
  CollabDecisionVerdict,
  TeamMemberRecord
} from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import { formatDesignFeedbackPrompt } from '@/store/collab/ui-explore-parser'
import { useHarpiaHubStore } from '@/store/hub/harpia-hub-store'
import { getActiveHarpiaRuntimeClient } from '../../../../../bridge/install-harpia-api'

interface TeamDecisionCardProps {
  decision: CollabDecisionRecord
  members: TeamMemberRecord[]
  topicTitle: string
  activeVariant?: number | null
  onPreviewVariant?: (variantIndex: number) => void
  onOpenArtifact?: (variantIndex?: number | null) => void
  hasHtmlArtifact?: boolean
  compact?: boolean
  openAnnotationCount?: number
}

export function TeamDecisionCard({
  decision,
  members,
  topicTitle,
  activeVariant,
  onPreviewVariant,
  onOpenArtifact,
  hasHtmlArtifact = false,
  compact = false,
  openAnnotationCount = 0
}: TeamDecisionCardProps): React.JSX.Element {
  const answerDecision = useTeamCollabStore((s) => s.answerDecision)
  const cancelDecision = useTeamCollabStore((s) => s.cancelDecision)
  const markDecisionResumed = useTeamCollabStore((s) => s.markDecisionResumed)
  const annotationsByMessage = useTeamCollabStore((s) => s.annotationsByMessage)
  const hubConnection = useHarpiaHubStore((s) => s.connection)
  const hubServerInfo = useHarpiaHubStore((s) => s.serverInfo)

  const defaultResponderId = useMemo(() => {
    if (decision.assignedMemberIds.length > 0) {
      const assigned = members.find((m) => decision.assignedMemberIds.includes(m.id))
      if (assigned) return assigned.id
    }
    const teammate = members.find((m) => !m.isSelf)
    return teammate?.id ?? members[0]?.id ?? ''
  }, [decision.assignedMemberIds, members])

  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(
    decision.selectedOptionId ?? null
  )
  const [verdict, setVerdict] = useState<CollabDecisionVerdict>('approve')
  const [customAnswer, setCustomAnswer] = useState('')
  const [useCustom, setUseCustom] = useState(false)
  const [comment, setComment] = useState('')
  const [responderId, setResponderId] = useState(defaultResponderId)
  const [submitting, setSubmitting] = useState(false)
  const [resumingManually, setResumingManually] = useState(false)

  useEffect(() => {
    if (!responderId && defaultResponderId) {
      setResponderId(defaultResponderId)
    }
  }, [defaultResponderId, responderId])

  useEffect(() => {
    if (typeof activeVariant === 'number' && decision.status === 'pending') {
      const matching = decision.options.find((o) => o.variantIndex === activeVariant)
      if (matching) {
        setSelectedOptionId(matching.id)
        setUseCustom(false)
      }
    }
  }, [activeVariant, decision.options, decision.status])

  const assignedNames = useMemo(() => {
    if (decision.assignedMemberIds.length === 0) return []
    return decision.assignedMemberIds
      .map((id) => members.find((m) => m.id === id)?.name)
      .filter((name): name is string => Boolean(name))
  }, [decision.assignedMemberIds, members])

  const handleCopyReviewLink = async (): Promise<void> => {
    const base =
      hubServerInfo?.publicUrl ||
      hubConnection?.serverUrl ||
      (typeof window !== 'undefined' && window.location.origin.startsWith('http')
        ? window.location.origin
        : 'http://127.0.0.1:4270')
    const url = `${base.replace(/\/+$/, '')}/collab/review/${decision.shareToken}`
    try {
      await navigator.clipboard.writeText(url)
      toast.success('Review link copied', {
        description: 'Share this link with your teammate to inspect and vote in their browser.'
      })
    } catch {
      toast.info(url)
    }
  }

  const handleSubmit = async (overrideVerdict?: CollabDecisionVerdict): Promise<void> => {
    const finalVerdict = overrideVerdict ?? verdict
    if (!useCustom && !selectedOptionId) {
      toast.error('Select an option first')
      return
    }
    if (useCustom && !customAnswer.trim()) {
      toast.error('Type your answer first')
      return
    }
    setSubmitting(true)
    try {
      const responder = members.find((m) => m.id === responderId)
      await answerDecision({
        decisionId: decision.id,
        shareToken: null,
        selectedOptionId: useCustom ? null : selectedOptionId,
        customAnswer: useCustom ? customAnswer.trim() : null,
        comment: comment.trim() || null,
        verdict: finalVerdict,
        answeredByMemberId: responder?.id ?? null,
        answeredByName: responder?.name ?? null,
        pqSignatureJson: null,
        pqSignerPublicKeyJson: null
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to submit decision')
    } finally {
      setSubmitting(false)
    }
  }

  const handleManualSendToAi = async (): Promise<void> => {
    const runtimeClient = getActiveHarpiaRuntimeClient()
    if (!runtimeClient) {
      toast.error('No active AI runtime available')
      return
    }
    const targetSessionId =
      decision.linkedSessionId && runtimeClient.agentSessions.hasSession(decision.linkedSessionId)
        ? decision.linkedSessionId
        : runtimeClient.agentSessions.listLiveSessions()[0]?.sessionId
    if (!targetSessionId) {
      toast.error('Open an AI chat session first to deliver this decision')
      return
    }
    const openAnns = (annotationsByMessage[decision.messageId] ?? []).filter(
      (a) => a.status === 'open'
    )
    const prompt = formatDesignFeedbackPrompt({
      topicTitle,
      decision,
      annotations: openAnns,
      mode: decision.verdict === 'revise' ? 'revise' : 'implement'
    })
    setResumingManually(true)
    try {
      await runtimeClient.agentSessions.sendTurn({
        sessionId: targetSessionId,
        text: prompt
      })
      await markDecisionResumed(decision.id)
      toast.success('Feedback delivered to AI chat')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send decision to AI chat')
    } finally {
      setResumingManually(false)
    }
  }

  if (decision.status === 'answered') {
    const chosen = decision.selectedOptionLabel ?? decision.customAnswer ?? 'Decided'
    const isRevise = decision.verdict === 'revise'
    return (
      <div
        className={cn(
          'mt-2 rounded-lg border p-2.5 text-xs',
          isRevise
            ? 'border-amber-500/35 bg-amber-500/8'
            : 'border-emerald-500/30 bg-emerald-500/8'
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div
            className={cn(
              'flex items-center gap-1.5 font-medium',
              isRevise ? 'text-amber-300' : 'text-emerald-300'
            )}
          >
            {isRevise ? (
              <RefreshCw className="size-3.5 shrink-0" />
            ) : (
              <CheckCircle2 className="size-3.5 shrink-0" />
            )}
            <span>{isRevise ? 'Revision requested (Next Round)' : 'Approved to build'}</span>
          </div>
          {decision.agentResumed ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-200">
              <Bot className="size-3" />
              AI resumed
            </span>
          ) : (
            <button
              type="button"
              disabled={resumingManually}
              onClick={() => void handleManualSendToAi()}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background/70 px-2 py-0.5 text-[10px] font-medium text-foreground transition-colors hover:border-[#D9531E]/60 hover:text-[#F97316]"
            >
              <Send className="size-2.5" />
              {resumingManually ? 'Sending...' : 'Send to AI'}
            </button>
          )}
        </div>
        <p className="mt-1.5 text-[11px] text-muted-foreground">{decision.question}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/18 px-2 py-0.5 text-xs font-semibold text-emerald-100">
            <Check className="size-3" />
            {chosen}
          </span>
          {decision.answeredByName ? (
            <span className="text-[11px] text-muted-foreground">by {decision.answeredByName}</span>
          ) : null}
          {decision.pqSignatureVerified ? (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200"
              title={`Verified with Ed25519 + ML-DSA-87${decision.pqSignerFingerprint ? ` (${decision.pqSignerFingerprint})` : ''}`}
            >
              <ShieldCheck className="size-2.5 shrink-0" />
              PQ Verified
            </span>
          ) : null}
        </div>
        {decision.comment ? (
          <p className="mt-1.5 rounded border border-border/60 bg-background/50 px-2 py-1 text-[11px] text-foreground/90">
            {decision.comment}
          </p>
        ) : null}
      </div>
    )
  }

  if (decision.status === 'cancelled') {
    return (
      <div className="mt-2 rounded-lg border border-border/70 bg-muted/30 p-2.5 text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5 font-medium">
          <XCircle className="size-3.5" />
          <span>Decision cancelled</span>
        </div>
        <p className="mt-1 text-[11px] line-through">{decision.question}</p>
      </div>
    )
  }

  return (
    <div className="mt-2 rounded-lg border border-[#D9531E]/40 bg-[#D9531E]/[0.06] p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1 font-medium text-[#F97316]">
          <Clock className="size-3.5 shrink-0" />
          {assignedNames.length > 0 ? `Waiting on ${assignedNames.join(', ')}` : 'Decision requested'}
        </span>
        <div className="flex items-center gap-1">
          {decision.autoResumeAgent ? (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-[#D9531E]/40 bg-[#D9531E]/15 px-2 py-0.5 text-[10px] font-medium text-[#FDBA74]"
              title="Linked AI agent will automatically continue once answered"
            >
              <Sparkles className="size-2.5" />
              AI waiting
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => void handleCopyReviewLink()}
            title="Copy live browser review link for teammate"
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/60 px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
          >
            <Link2 className="size-2.5" />
            Link
          </button>
        </div>
      </div>

      <p className="mt-1.5 text-[12px] font-medium leading-snug text-foreground">
        {decision.question}
      </p>

      <div className="mt-2 flex flex-col gap-1.5" role="radiogroup" aria-label={decision.question}>
        {decision.options.map((opt, idx) => {
          const isSelected = !useCustom && selectedOptionId === opt.id
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              onClick={() => {
                setSelectedOptionId(opt.id)
                setUseCustom(false)
                if (typeof opt.variantIndex === 'number') {
                  onPreviewVariant?.(opt.variantIndex)
                }
              }}
              className={cn(
                'group flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors',
                isSelected
                  ? 'border-[#D9531E] bg-[#D9531E]/15 text-foreground'
                  : 'border-border/80 bg-background/70 text-foreground/90 hover:border-foreground/30 hover:bg-accent/50'
              )}
            >
              <span
                className={cn(
                  'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded text-[10px] font-semibold',
                  isSelected
                    ? 'bg-[#D9531E] text-white'
                    : 'border border-border bg-muted text-muted-foreground'
                )}
              >
                {opt.variantIndex ?? idx + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-medium leading-tight">{opt.label}</span>
                {opt.description ? (
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    {opt.description}
                  </span>
                ) : null}
              </span>
              {hasHtmlArtifact && typeof opt.variantIndex === 'number' && onOpenArtifact ? (
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation()
                    onOpenArtifact(opt.variantIndex)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      e.stopPropagation()
                      onOpenArtifact(opt.variantIndex)
                    }
                  }}
                  className="shrink-0 rounded border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground opacity-80 hover:border-[#D9531E]/60 hover:text-foreground"
                >
                  Preview
                </span>
              ) : null}
            </button>
          )
        })}

        {decision.allowCustomAnswer ? (
          <div className="mt-0.5">
            <button
              type="button"
              onClick={() => setUseCustom((v) => !v)}
              className={cn(
                'w-full rounded-md border px-2.5 py-1.5 text-left text-[11px] transition-colors',
                useCustom
                  ? 'border-[#D9531E] bg-[#D9531E]/12 text-foreground'
                  : 'border-dashed border-border/80 text-muted-foreground hover:text-foreground'
              )}
            >
              {useCustom ? 'Custom answer selected' : '+ Write a custom direction instead'}
            </button>
            {useCustom ? (
              <input
                type="text"
                value={customAnswer}
                onChange={(e) => setCustomAnswer(e.target.value)}
                placeholder="Describe your preferred direction..."
                className="mt-1.5 w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
              />
            ) : null}
          </div>
        ) : null}
      </div>

      {!compact ? (
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          rows={2}
          placeholder="Optional note or tweaks for the team / AI..."
          className="mt-2 w-full resize-none rounded-md border border-border/80 bg-background/80 px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
        />
      ) : (
        <input
          type="text"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="Optional note..."
          className="mt-2 w-full rounded-md border border-border/80 bg-background/80 px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
        />
      )}

      {/* Verdict selector: Approve & Build vs Request Revision */}
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        <button
          type="button"
          onClick={() => setVerdict('approve')}
          className={cn(
            'flex items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors',
            verdict === 'approve'
              ? 'border-emerald-500/70 bg-emerald-500/18 text-emerald-100'
              : 'border-border/70 bg-background/50 text-muted-foreground hover:text-foreground'
          )}
        >
          <CheckCircle2 className="size-3" />
          Approve &amp; Build
        </button>
        <button
          type="button"
          onClick={() => setVerdict('revise')}
          className={cn(
            'flex items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors',
            verdict === 'revise'
              ? 'border-amber-500/70 bg-amber-500/18 text-amber-100'
              : 'border-border/70 bg-background/50 text-muted-foreground hover:text-foreground'
          )}
        >
          <RefreshCw className="size-3" />
          Request Revision
          {openAnnotationCount > 0 ? ` (${openAnnotationCount})` : ''}
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        {hubConnection ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <ShieldCheck className="size-3 text-emerald-400" />
            <span>
              As <strong className="font-medium text-foreground">{hubConnection.userName}</strong>
            </span>
          </span>
        ) : (
          <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <User className="size-3" />
            <span>As</span>
            <select
              value={responderId}
              onChange={(e) => setResponderId(e.target.value)}
              aria-label="Answer as team member"
              className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground focus:border-[#D9531E] focus:outline-none"
            >
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                  {m.isSelf ? ' (You)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void cancelDecision(decision.id)}
            className="rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting || (!useCustom && !selectedOptionId)}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1 rounded-md bg-[#D9531E] px-2.5 py-1 text-[11px] font-semibold text-white transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Check className="size-3" />
            {submitting
              ? 'Sending...'
              : verdict === 'revise'
                ? 'Send Revision Notes'
                : decision.autoResumeAgent
                  ? 'Approve & Resume AI'
                  : 'Approve Choice'}
          </button>
        </div>
      </div>
    </div>
  )
}
