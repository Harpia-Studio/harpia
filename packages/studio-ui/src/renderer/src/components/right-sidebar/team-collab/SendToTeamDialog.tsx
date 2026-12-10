import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileCode2, ListChecks, MessagesSquare, Plus, Send, Sparkles, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { CollabDecisionOptionInput } from '@harpia/protocol'
import { useAppStore } from '@/store/index'
import { type ShareToTeamDraft, useTeamCollabStore } from '@/store/collab/team-collab-store'
import { getActiveHarpiaRuntimeClient } from '../../../../../bridge/install-harpia-api'

export function SendToTeamDialog(): React.JSX.Element | null {
  const shareDraft = useTeamCollabStore((s) => s.shareDraft)
  if (!shareDraft) return null
  return <SendToTeamDialogInner shareDraft={shareDraft} />
}

function SendToTeamDialogInner({
  shareDraft
}: {
  shareDraft: ShareToTeamDraft
}): React.JSX.Element {
  const topics = useTeamCollabStore((s) => s.topics)
  const activeTopicId = useTeamCollabStore((s) => s.activeTopicId)
  const members = useTeamCollabStore((s) => s.members)
  const hydrated = useTeamCollabStore((s) => s.hydrated)
  const hydrate = useTeamCollabStore((s) => s.hydrate)
  const createTopic = useTeamCollabStore((s) => s.createTopic)
  const sendMessage = useTeamCollabStore((s) => s.sendMessage)
  const selectTopic = useTeamCollabStore((s) => s.selectTopic)
  const markDraftShared = useTeamCollabStore((s) => s.markDraftShared)
  const closeArtifactViewer = useTeamCollabStore((s) => s.closeArtifactViewer)
  const closeShareModal = useTeamCollabStore((s) => s.closeShareModal)

  const hasSuggested = (shareDraft.suggestedOptions?.length ?? 0) > 0
  const initialTeammate = members.find((m) => !m.isSelf)
  const preferredTopicId =
    topics.length > 0
      ? activeTopicId && topics.some((t) => t.id === activeTopicId)
        ? activeTopicId
        : topics[0].id
      : ''

  const [targetMode, setTargetMode] = useState<'existing' | 'new'>(() =>
    topics.length > 0 ? 'existing' : 'new'
  )
  const [selectedTopicId, setSelectedTopicId] = useState<string>(preferredTopicId)
  const [newTopicTitle, setNewTopicTitle] = useState(
    () => shareDraft.sourceLabel ?? 'UI Design Review'
  )
  const [newTopicMembers, setNewTopicMembers] = useState<string[]>(() =>
    initialTeammate ? [initialTeammate.id] : []
  )
  const [body, setBody] = useState(() => shareDraft.body)
  const [includeDecision, setIncludeDecision] = useState(
    () => hasSuggested || Boolean(shareDraft.suggestedQuestion)
  )
  const [question, setQuestion] = useState(
    () =>
      shareDraft.suggestedQuestion ??
      (hasSuggested ? 'Which direction should we build?' : '')
  )
  const [options, setOptions] = useState<CollabDecisionOptionInput[]>(() =>
    hasSuggested
      ? shareDraft.suggestedOptions ?? []
      : [
          { id: 'opt-1', label: 'Direction 1', description: null, variantIndex: 1 },
          { id: 'opt-2', label: 'Direction 2', description: null, variantIndex: 2 },
          { id: 'opt-3', label: 'Direction 3', description: null, variantIndex: 3 }
        ]
  )
  const [assignedMemberId, setAssignedMemberId] = useState(() => initialTeammate?.id ?? '')
  const [autoResumeAgent, setAutoResumeAgent] = useState(
    () => shareDraft.defaultAutoResume ?? true
  )
  const [submitting, setSubmitting] = useState(false)
  const syncedDraftRef = useRef<ShareToTeamDraft>(shareDraft)

  useEffect(() => {
    if (!hydrated) {
      void hydrate()
    }
  }, [hydrated, hydrate])

  useEffect(() => {
    if (syncedDraftRef.current === shareDraft) return
    syncedDraftRef.current = shareDraft
    const nextSuggested = (shareDraft.suggestedOptions?.length ?? 0) > 0
    setBody(shareDraft.body)
    setIncludeDecision(nextSuggested || Boolean(shareDraft.suggestedQuestion))
    setQuestion(
      shareDraft.suggestedQuestion ??
        (nextSuggested ? 'Which direction should we build?' : '')
    )
    setOptions(
      nextSuggested
        ? shareDraft.suggestedOptions ?? []
        : [
            { id: 'opt-1', label: 'Direction 1', description: null, variantIndex: 1 },
            { id: 'opt-2', label: 'Direction 2', description: null, variantIndex: 2 },
            { id: 'opt-3', label: 'Direction 3', description: null, variantIndex: 3 }
          ]
    )
    setAutoResumeAgent(shareDraft.defaultAutoResume ?? true)
    setNewTopicTitle(shareDraft.sourceLabel ?? 'UI Design Review')
  }, [shareDraft])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeShareModal()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [closeShareModal])

  const teammates = members.filter((m) => !m.isSelf)
  const resolvedSessionId =
    shareDraft.linkedSessionId ??
    getActiveHarpiaRuntimeClient()?.agentSessions.listLiveSessions()[0]?.sessionId ??
    null

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const cleanOptions = options
      .map((o, idx) => ({
        id: o.id ?? `opt-${idx + 1}`,
        label: o.label.trim(),
        description: o.description?.trim() || null,
        variantIndex: o.variantIndex ?? idx + 1
      }))
      .filter((o) => o.label.length > 0)

    if (includeDecision && (!question.trim() || cleanOptions.length === 0)) {
      toast.error('Provide a decision question and at least one option')
      return
    }

    setSubmitting(true)
    try {
      let topicId = selectedTopicId
      if (targetMode === 'new' || !topicId) {
        if (!newTopicTitle.trim()) {
          toast.error('Enter a topic title')
          setSubmitting(false)
          return
        }
        const created = await createTopic({
          workspaceId: null,
          title: newTopicTitle.trim(),
          description: null,
          memberIds: newTopicMembers,
          linkedSessionId: resolvedSessionId,
          autoResumeAgent
        })
        if (!created) throw new Error('Could not create topic')
        topicId = created.id
      }

      const sentMessage = await sendMessage({
        topicId,
        senderKind: 'human',
        senderMemberId: null,
        senderName: null,
        sourceSessionId: resolvedSessionId,
        body: body.trim(),
        attachments: shareDraft.attachments,
        decision: includeDecision
          ? {
              question: question.trim(),
              options: cleanOptions,
              allowCustomAnswer: true,
              assignedMemberIds: assignedMemberId ? [assignedMemberId] : [],
              linkedSessionId: resolvedSessionId,
              autoResumeAgent
            }
          : null
      })

      if (shareDraft.sourceDraftId) {
        void markDraftShared(shareDraft.sourceDraftId, topicId, sentMessage?.id ?? null)
        closeArtifactViewer()
      }

      closeShareModal()
      // Open the right sidebar directly on the Team topic so the user sees it immediately.
      const appStore = useAppStore.getState()
      if (!appStore.rightSidebarOpen) {
        appStore.toggleRightSidebar()
      }
      appStore.setRightSidebarTab('team-collab')
      await selectTopic(topicId)
      toast.success('Shared to Team Topic', {
        description:
          includeDecision && autoResumeAgent
            ? 'Your AI agent will automatically continue once your teammate chooses.'
            : undefined
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to share to team topic')
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Send to Team Topic"
      onClick={closeShareModal}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[86vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-[#13161D] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <MessagesSquare className="size-4 text-[#D9531E]" />
            <h2 className="text-sm font-semibold text-foreground">Send to Team Topic</h2>
          </div>
          <button
            type="button"
            onClick={closeShareModal}
            aria-label="Close"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="space-y-3 overflow-y-auto p-4 text-xs scrollbar-sleek">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={topics.length === 0}
              onClick={() => setTargetMode('existing')}
              className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
                targetMode === 'existing'
                  ? 'border-[#D9531E] bg-[#D9531E]/15 text-foreground'
                  : 'border-border text-muted-foreground disabled:opacity-40'
              }`}
            >
              Existing topic
            </button>
            <button
              type="button"
              onClick={() => setTargetMode('new')}
              className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
                targetMode === 'new'
                  ? 'border-[#D9531E] bg-[#D9531E]/15 text-foreground'
                  : 'border-border text-muted-foreground'
              }`}
            >
              + New topic
            </button>
          </div>

          {targetMode === 'existing' && topics.length > 0 ? (
            <label className="block space-y-1">
              <span className="text-[11px] text-muted-foreground">Destination topic</span>
              <select
                value={selectedTopicId}
                onChange={(e) => setSelectedTopicId(e.target.value)}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none"
              >
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <div className="space-y-2 rounded-lg border border-border/70 bg-background/50 p-2.5">
              <input
                type="text"
                value={newTopicTitle}
                onChange={(e) => setNewTopicTitle(e.target.value)}
                placeholder="Topic title (e.g. Frontdesk Dashboard Redesign)"
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
              />
              {teammates.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {teammates.map((m) => {
                    const active = newTopicMembers.includes(m.id)
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() =>
                          setNewTopicMembers((prev) =>
                            active ? prev.filter((id) => id !== m.id) : [...prev, m.id]
                          )
                        }
                        className={`rounded-full border px-2 py-0.5 text-[11px] ${
                          active
                            ? 'border-[#D9531E] bg-[#D9531E]/18 text-foreground'
                            : 'border-border text-muted-foreground'
                        }`}
                      >
                        {m.name}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          )}

          {shareDraft.attachments.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {shareDraft.attachments.map((att, idx) => (
                <span
                  key={`${att.title}-${idx}`}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#D9531E]/40 bg-[#D9531E]/10 px-2.5 py-1 text-[11px] font-medium text-foreground"
                >
                  <FileCode2 className="size-3.5 text-[#F97316]" />
                  <span>{att.title}</span>
                </span>
              ))}
            </div>
          ) : null}

          <label className="block space-y-1">
            <span className="text-[11px] text-muted-foreground">Message to team</span>
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={3}
              placeholder="Add context for your teammate..."
              className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none"
            />
          </label>

          <div className="rounded-lg border border-border/80 bg-background/50 p-3">
            <label className="flex cursor-pointer items-center gap-2 font-medium text-foreground">
              <input
                type="checkbox"
                checked={includeDecision}
                onChange={(e) => setIncludeDecision(e.target.checked)}
                className="accent-[#D9531E]"
              />
              <ListChecks className="size-3.5 text-[#F97316]" />
              <span>Request a decision (clickable options like Ask Question mode)</span>
            </label>

            {includeDecision ? (
              <div className="mt-2.5 space-y-2">
                <input
                  type="text"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="Question for your teammate..."
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
                />
                <div className="space-y-1">
                  {options.map((opt, idx) => (
                    <div key={opt.id ?? idx} className="flex items-center gap-1.5">
                      <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted text-[10px] font-semibold text-muted-foreground">
                        {idx + 1}
                      </span>
                      <input
                        type="text"
                        value={opt.label}
                        onChange={(e) =>
                          setOptions((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, label: e.target.value } : item
                            )
                          )
                        }
                        className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-xs focus:border-[#D9531E] focus:outline-none"
                      />
                      {options.length > 1 ? (
                        <button
                          type="button"
                          onClick={() => setOptions((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      ) : null}
                    </div>
                  ))}
                  {options.length < 8 ? (
                    <button
                      type="button"
                      onClick={() =>
                        setOptions((prev) => [
                          ...prev,
                          {
                            id: `opt-${prev.length + 1}`,
                            label: `Direction ${prev.length + 1}`,
                            description: null,
                            variantIndex: prev.length + 1
                          }
                        ])
                      }
                      className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      <Plus className="size-3" />
                      Add option
                    </button>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  {teammates.length > 0 ? (
                    <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span>Reviewer</span>
                      <select
                        value={assignedMemberId}
                        onChange={(e) => setAssignedMemberId(e.target.value)}
                        className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
                      >
                        <option value="">Any topic member</option>
                        {teammates.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-foreground">
                    <input
                      type="checkbox"
                      checked={autoResumeAgent}
                      onChange={(e) => setAutoResumeAgent(e.target.checked)}
                      className="accent-[#D9531E]"
                    />
                    <Sparkles className="size-3 text-[#F97316]" />
                    <span>Wait & auto-resume AI chat when answered</span>
                  </label>
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
          <button
            type="button"
            onClick={closeShareModal}
            className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#D9531E] px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-95 disabled:opacity-45"
          >
            <Send className="size-3.5" />
            {submitting ? 'Sending...' : 'Send to Topic'}
          </button>
        </div>
      </form>
    </div>,
    document.body
  )
}
