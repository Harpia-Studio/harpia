import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileCode2,
  FileText,
  Layers,
  Link2,
  MessagesSquare,
  Plus,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import { toast } from 'sonner'
import type { CollabAttachment, CollabMessageRecord, TeamMemberRecord } from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import { useHarpiaHubStore } from '@/store/hub/harpia-hub-store'
import { getActiveHarpiaRuntimeClient } from '../../../../../bridge/install-harpia-api'
import { TeamDecisionCard } from './TeamDecisionCard'
import { TeamTopicComposer } from './TeamTopicComposer'

type TopicFilter = 'all' | 'waiting' | 'resolved'

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase()
}

function formatShortTime(tsMs: number): string {
  try {
    const diffMs = Date.now() - tsMs
    if (diffMs < 60_000) return 'now'
    if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m`
    if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h`
    return new Date(tsMs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  } catch {
    return ''
  }
}

function MemberAvatar({
  member,
  size = 'sm',
  online
}: {
  member: TeamMemberRecord
  size?: 'xs' | 'sm'
  online?: boolean
}): React.JSX.Element {
  return (
    <span className="relative inline-flex shrink-0">
      <span
        title={`${member.name}${member.role ? ` (${member.role})` : ''}${online ? ' · Online' : ''}`}
        style={{ backgroundColor: member.avatarColor }}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white ring-1 ring-background',
          size === 'xs' ? 'size-4 text-[9px]' : 'size-5 text-[10px]'
        )}
      >
        {initials(member.name)}
      </span>
      {online ? (
        <span className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full bg-emerald-400 ring-1 ring-background" />
      ) : null}
    </span>
  )
}

function MessageAttachmentView({
  topicId,
  message,
  attachment
}: {
  topicId: string
  message: CollabMessageRecord
  attachment: CollabAttachment
}): React.JSX.Element {
  const openArtifactViewer = useTeamCollabStore((s) => s.openArtifactViewer)

  if (attachment.kind === 'html-artifact') {
    return (
      <div className="mt-1.5 rounded-lg border border-border/80 bg-[#14171F] p-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-[#D9531E]/15 text-[#F97316]">
              <Layers className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="truncate text-xs font-medium text-foreground">{attachment.title}</p>
              <p className="text-[10px] text-muted-foreground">Interactive HTML Artifact</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => openArtifactViewer(topicId, message, attachment.id, 1)}
            className="shrink-0 rounded-md bg-[#D9531E] px-2 py-1 text-[11px] font-semibold text-white transition-opacity hover:opacity-95"
          >
            {message.decision ? 'Inspect & Decide' : 'Open Preview'}
          </button>
        </div>
      </div>
    )
  }

  if (attachment.kind === 'image' && (attachment.content || attachment.url)) {
    const src = attachment.content ?? attachment.url ?? ''
    return (
      <figure className="mt-1.5 overflow-hidden rounded-lg border border-border/80 bg-muted/20">
        <img
          src={src}
          alt={attachment.title}
          className="max-h-48 w-full object-cover"
          loading="lazy"
        />
        <figcaption className="truncate px-2 py-1 text-[10px] text-muted-foreground">
          {attachment.title}
        </figcaption>
      </figure>
    )
  }

  if (attachment.kind === 'video' && (attachment.content || attachment.url)) {
    const src = attachment.content ?? attachment.url ?? ''
    return (
      <div className="mt-1.5 overflow-hidden rounded-lg border border-border/80 bg-black">
        <video controls src={src} className="max-h-48 w-full" />
        <p className="truncate px-2 py-1 text-[10px] text-muted-foreground">{attachment.title}</p>
      </div>
    )
  }

  if (attachment.kind === 'link' && attachment.url) {
    return (
      <a
        href={attachment.url}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/20 px-2.5 py-2 text-xs text-foreground transition-colors hover:border-[#D9531E]/60"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Link2 className="size-3.5 shrink-0 text-[#F97316]" />
          <span className="truncate font-medium">{attachment.title}</span>
        </span>
        <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
      </a>
    )
  }

  return (
    <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-border/80 bg-muted/20 px-2.5 py-1.5 text-xs">
      {attachment.kind === 'markdown-artifact' ? (
        <FileText className="size-3.5 shrink-0 text-sky-400" />
      ) : (
        <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{attachment.title}</span>
    </div>
  )
}

export default function TeamCollabPanel(): React.JSX.Element {
  const members = useTeamCollabStore((s) => s.members)
  const topics = useTeamCollabStore((s) => s.topics)
  const activeTopicId = useTeamCollabStore((s) => s.activeTopicId)
  const messagesByTopic = useTeamCollabStore((s) => s.messagesByTopic)
  const hydrated = useTeamCollabStore((s) => s.hydrated)
  const hydrate = useTeamCollabStore((s) => s.hydrate)
  const upsertMember = useTeamCollabStore((s) => s.upsertMember)
  const deleteMember = useTeamCollabStore((s) => s.deleteMember)
  const createTopic = useTeamCollabStore((s) => s.createTopic)
  const updateTopic = useTeamCollabStore((s) => s.updateTopic)
  const deleteTopic = useTeamCollabStore((s) => s.deleteTopic)
  const selectTopic = useTeamCollabStore((s) => s.selectTopic)
  const openArtifactViewer = useTeamCollabStore((s) => s.openArtifactViewer)
  const hubConnection = useHarpiaHubStore((s) => s.connection)
  const hubConnectionState = useHarpiaHubStore((s) => s.connectionState)
  const pqStatus = useHarpiaHubStore((s) => s.pqStatus)
  const onlineUserIds = useHarpiaHubStore((s) => s.onlineUserIds)
  const openHubModal = useHarpiaHubStore((s) => s.openModal)

  const handleOpenHubSettings = (): void => {
    const app = useAppStore.getState()
    app.openSettingsTarget({ pane: 'harpia-hub', repoId: null })
    app.openSettingsPage()
  }

  const [filter, setFilter] = useState<TopicFilter>('all')
  const [query, setQuery] = useState('')
  const [showRoster, setShowRoster] = useState(false)
  const [showNewTopic, setShowNewTopic] = useState(false)
  const [showTopicMembers, setShowTopicMembers] = useState(false)

  // New team member form
  const [newMemberName, setNewMemberName] = useState('')
  const [newMemberRole, setNewMemberRole] = useState('')

  // New topic form
  const [newTopicTitle, setNewTopicTitle] = useState('')
  const [newTopicDesc, setNewTopicDesc] = useState('')
  const [newTopicMembers, setNewTopicMembers] = useState<string[]>([])
  const [newTopicSessionId, setNewTopicSessionId] = useState('')
  const [newTopicAutoResume, setNewTopicAutoResume] = useState(true)

  const messagesEndRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!hydrated) {
      void hydrate()
    }
  }, [hydrated, hydrate])

  const activeTopic = useMemo(
    () => topics.find((t) => t.id === activeTopicId) ?? null,
    [topics, activeTopicId]
  )
  const activeMessages = useMemo(
    () => (activeTopicId ? (messagesByTopic[activeTopicId] ?? []) : []),
    [activeTopicId, messagesByTopic]
  )

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [activeMessages.length])

  const liveSessions = useMemo(() => {
    const client = getActiveHarpiaRuntimeClient()
    return client ? client.agentSessions.listLiveSessions() : []
  }, [showNewTopic, activeTopicId])

  const filteredTopics = useMemo(() => {
    const q = query.trim().toLowerCase()
    return topics.filter((t) => {
      if (filter === 'waiting' && t.status !== 'waiting-decision' && t.pendingDecisionCount === 0) {
        return false
      }
      if (filter === 'resolved' && t.status !== 'resolved') {
        return false
      }
      if (!q) return true
      return (
        t.title.toLowerCase().includes(q) ||
        (t.lastMessagePreview?.toLowerCase().includes(q) ?? false)
      )
    })
  }, [topics, filter, query])

  const handleAddMember = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!newMemberName.trim()) return
    try {
      const created = await upsertMember({
        id: null,
        name: newMemberName.trim(),
        handle: null,
        role: newMemberRole.trim() || null,
        email: null,
        avatarColor: null,
        isSelf: false
      })
      if (created) {
        setNewMemberName('')
        setNewMemberRole('')
        setNewTopicMembers((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]))
        toast.success(`Added ${created.name} to your team`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add team member')
    }
  }

  const handleCreateTopic = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!newTopicTitle.trim()) return
    try {
      const topic = await createTopic({
        workspaceId: null,
        title: newTopicTitle.trim(),
        description: newTopicDesc.trim() || null,
        memberIds: newTopicMembers,
        linkedSessionId: newTopicSessionId || liveSessions[0]?.sessionId || null,
        autoResumeAgent: newTopicAutoResume
      })
      if (topic) {
        setNewTopicTitle('')
        setNewTopicDesc('')
        setNewTopicMembers([])
        setShowNewTopic(false)
        await selectTopic(topic.id)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create topic')
    }
  }

  const toggleTopicMember = async (memberId: string): Promise<void> => {
    if (!activeTopic) return
    const exists = activeTopic.memberIds.includes(memberId)
    const next = exists
      ? activeTopic.memberIds.filter((id) => id !== memberId)
      : [...activeTopic.memberIds, memberId]
    try {
      await updateTopic({
        id: activeTopic.id,
        title: null,
        description: null,
        status: null,
        memberIds: next,
        linkedSessionId: null,
        autoResumeAgent: null
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update topic members')
    }
  }

  const toggleTopicAutoResume = async (): Promise<void> => {
    if (!activeTopic) return
    try {
      await updateTopic({
        id: activeTopic.id,
        title: null,
        description: null,
        status: null,
        memberIds: null,
        linkedSessionId: null,
        autoResumeAgent: !activeTopic.autoResumeAgent
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update auto-resume')
    }
  }

  const updateTopicLinkedSession = async (sessionId: string): Promise<void> => {
    if (!activeTopic) return
    try {
      await updateTopic({
        id: activeTopic.id,
        title: null,
        description: null,
        status: null,
        memberIds: null,
        linkedSessionId: sessionId ? sessionId : null,
        autoResumeAgent: null
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not link AI session')
    }
  }

  // ---------------------------------------------------------------------------
  // Active Topic Thread View
  // ---------------------------------------------------------------------------
  if (activeTopic) {
    const topicMembers = members.filter((m) => activeTopic.memberIds.includes(m.id))

    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="shrink-0 border-b border-border px-2.5 py-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setShowTopicMembers(false)
                void selectTopic(null)
              }}
              aria-label="Back to topics"
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" />
            </button>
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-xs font-semibold text-foreground">{activeTopic.title}</h2>
              {activeTopic.description ? (
                <p className="truncate text-[10px] text-muted-foreground">
                  {activeTopic.description}
                </p>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => setShowTopicMembers((v) => !v)}
              title="Manage topic participants"
              className={cn(
                'flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors',
                showTopicMembers
                  ? 'border-[#D9531E]/60 bg-[#D9531E]/10 text-foreground'
                  : 'border-border/70 text-muted-foreground hover:text-foreground'
              )}
            >
              <div className="flex -space-x-1">
                {topicMembers.slice(0, 3).map((m) => (
                  <MemberAvatar key={m.id} member={m} size="xs" />
                ))}
              </div>
              <UserPlus className="size-3" />
            </button>
          </div>

          {showTopicMembers ? (
            <div className="mt-2 rounded-lg border border-border bg-muted/30 p-2 text-xs">
              <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                Topic participants
              </p>
              <div className="flex flex-wrap gap-1">
                {members.map((m) => {
                  const active = activeTopic.memberIds.includes(m.id)
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => void toggleTopicMember(m.id)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                        active
                          ? 'border-[#D9531E]/60 bg-[#D9531E]/15 text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground'
                      )}
                    >
                      <MemberAvatar member={m} size="xs" />
                      <span>{m.name}</span>
                    </button>
                  )
                })}
              </div>
              <form onSubmit={(e) => void handleAddMember(e)} className="mt-2 flex gap-1">
                <input
                  type="text"
                  value={newMemberName}
                  onChange={(e) => setNewMemberName(e.target.value)}
                  placeholder="Add teammate (e.g. Kermit)"
                  className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 text-[11px] focus:border-[#D9531E] focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded bg-[#D9531E] px-2 py-1 text-[11px] font-medium text-white"
                >
                  Add
                </button>
              </form>
            </div>
          ) : null}

          <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-border/70 bg-muted/25 px-2 py-1 text-[11px]">
            <div className="flex min-w-0 items-center gap-1.5">
              <Bot className="size-3.5 shrink-0 text-[#F97316]" />
              <select
                value={activeTopic.linkedSessionId ?? ''}
                onChange={(e) => void updateTopicLinkedSession(e.target.value)}
                aria-label="Linked AI chat session"
                className="max-w-[130px] truncate rounded bg-transparent text-[11px] text-foreground focus:outline-none"
              >
                <option value="">No AI linked</option>
                {activeTopic.linkedSessionId &&
                !liveSessions.some((s) => s.sessionId === activeTopic.linkedSessionId) ? (
                  <option value={activeTopic.linkedSessionId}>
                    Session {activeTopic.linkedSessionId.slice(0, 8)}
                  </option>
                ) : null}
                {liveSessions.map((s) => (
                  <option key={s.sessionId} value={s.sessionId}>
                    {s.agent}: {s.conversationName}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={() => void toggleTopicAutoResume()}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors',
                activeTopic.autoResumeAgent
                  ? 'bg-[#D9531E]/20 text-[#FDBA74] ring-1 ring-[#D9531E]/40'
                  : 'bg-muted text-muted-foreground hover:text-foreground'
              )}
              title="Automatically resume linked AI agent when a teammate answers a decision"
            >
              <Sparkles className="size-2.5" />
              {activeTopic.autoResumeAgent ? 'Auto-resume ON' : 'Auto-resume OFF'}
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 py-3 scrollbar-sleek">
          {activeMessages.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border/80 px-4 py-8 text-center">
              <MessagesSquare className="size-6 text-muted-foreground/70" />
              <p className="mt-2 text-xs font-medium text-foreground">Start the conversation</p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                Share a /ui-explore HTML artifact, image, video, link, or decision question with your
                team.
              </p>
            </div>
          ) : (
            activeMessages.map((msg) => {
              const member = msg.senderMemberId
                ? members.find((m) => m.id === msg.senderMemberId)
                : null
              const htmlAttachment = msg.attachments.find((a) => a.kind === 'html-artifact')
              return (
                <article
                  key={msg.id}
                  className="rounded-lg border border-border/60 bg-card/60 p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {member ? (
                        <MemberAvatar member={member} size="xs" />
                      ) : (
                        <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-[9px] font-semibold text-foreground">
                          {msg.senderKind === 'agent' ? (
                            <Bot className="size-2.5 text-[#F97316]" />
                          ) : (
                            initials(msg.senderName)
                          )}
                        </span>
                      )}
                      <span className="truncate font-semibold text-foreground">
                        {msg.senderName}
                      </span>
                      {msg.sourceSessionId ? (
                        <span className="rounded bg-muted px-1 py-0.5 text-[9px] font-medium text-muted-foreground">
                          from AI chat
                        </span>
                      ) : null}
                    </div>
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {formatShortTime(msg.createdAtMs)}
                    </span>
                  </div>

                  {msg.body.trim() ? (
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/95">
                      {msg.body}
                    </p>
                  ) : null}

                  {msg.attachments.map((att) => (
                    <MessageAttachmentView
                      key={att.id}
                      topicId={activeTopic.id}
                      message={msg}
                      attachment={att}
                    />
                  ))}

                  {msg.decision ? (
                    <TeamDecisionCard
                      decision={msg.decision}
                      members={members}
                      topicTitle={activeTopic.title}
                      hasHtmlArtifact={Boolean(htmlAttachment)}
                      onOpenArtifact={
                        htmlAttachment
                          ? (variantIdx) =>
                              openArtifactViewer(activeTopic.id, msg, htmlAttachment.id, variantIdx)
                          : undefined
                      }
                      compact
                    />
                  ) : null}
                </article>
              )
            })
          )}
          <div ref={messagesEndRef} />
        </div>

        <TeamTopicComposer topic={activeTopic} members={members} />
      </div>
    )
  }

  // ---------------------------------------------------------------------------
  // Topics List View
  // ---------------------------------------------------------------------------
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="shrink-0 border-b border-border px-2.5 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <MessagesSquare className="size-3.5 text-[#D9531E]" />
            <h2 className="text-xs font-semibold text-foreground">Harpia Collab</h2>
          </div>
          <div className="flex items-center gap-1">
            {hubConnection ? (
              <button
                type="button"
                onClick={() => openHubModal('team')}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                title="Manage Harpia Hub team & invites"
              >
                <Users className="size-3" />
                <span>{members.length}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setShowRoster((v) => !v)
                  setShowNewTopic(false)
                }}
                className={cn(
                  'inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors',
                  showRoster
                    ? 'border-[#D9531E]/60 bg-[#D9531E]/12 text-foreground'
                    : 'border-border text-muted-foreground hover:text-foreground'
                )}
                title="Manage local team roster"
              >
                <Users className="size-3" />
                <span>{members.length}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setShowNewTopic((v) => !v)
                setShowRoster(false)
              }}
              className="inline-flex h-6 items-center gap-1 rounded-md bg-[#D9531E] px-2 text-[11px] font-semibold text-white transition-opacity hover:opacity-95"
            >
              <Plus className="size-3" />
              <span>Topic</span>
            </button>
          </div>
        </div>

        {/* Harpia Hub Live Connection Strip */}
        <button
          type="button"
          onClick={() => openHubModal(hubConnection ? 'team' : 'connect')}
          className={cn(
            'mt-2 flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-[11px] transition-colors',
            hubConnection
              ? hubConnectionState === 'connected'
                ? 'border-emerald-500/30 bg-emerald-500/[0.07] text-emerald-200 hover:border-emerald-500/50'
                : 'border-amber-500/30 bg-amber-500/[0.07] text-amber-200'
              : 'border-border/80 bg-muted/25 text-muted-foreground hover:border-[#D9531E]/50 hover:text-foreground'
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {hubConnection ? (
              <Wifi className="size-3 shrink-0" />
            ) : (
              <WifiOff className="size-3 shrink-0" />
            )}
            <span className="truncate font-medium">
              {hubConnection
                ? `${hubConnection.hubName} · ${onlineUserIds.length || 1} online`
                : 'Local mode · Connect or Host Hub'}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {pqStatus?.pqChannelActive ? (
              <span
                className="inline-flex items-center gap-0.5 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200"
                title={`Post-Quantum encrypted (${pqStatus.pqSuite ?? 'X25519 + ML-KEM-1024'})`}
              >
                <ShieldCheck className="size-2.5" />
                PQ
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1 rounded bg-background/60 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
              <Server className="size-2.5 text-[#F97316]" />
              Hub
            </span>
          </span>
        </button>

        <div className="mt-1.5 flex items-center justify-end">
          <button
            type="button"
            onClick={handleOpenHubSettings}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Settings className="size-2.5" />
            Harpia Hub Settings
          </button>
        </div>

        {showRoster ? (
          <div className="mt-2 rounded-lg border border-border bg-muted/25 p-2.5 text-xs">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold text-foreground">Your Team</span>
              <button
                type="button"
                onClick={() => setShowRoster(false)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
            <div className="space-y-1.5">
              {members.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/70 px-2 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <MemberAvatar member={m} size="sm" />
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">
                        {m.name}
                        {m.isSelf ? (
                          <span className="ml-1 text-[10px] text-muted-foreground">(You)</span>
                        ) : null}
                      </p>
                      <p className="truncate text-[10px] text-muted-foreground">
                        @{m.handle}
                        {m.role ? ` · ${m.role}` : ''}
                      </p>
                    </div>
                  </div>
                  {!m.isSelf ? (
                    <button
                      type="button"
                      aria-label={`Remove ${m.name}`}
                      onClick={() => void deleteMember(m.id)}
                      className="p-1 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
            <form onSubmit={(e) => void handleAddMember(e)} className="mt-2.5 space-y-1.5">
              <input
                type="text"
                value={newMemberName}
                onChange={(e) => setNewMemberName(e.target.value)}
                placeholder="Teammate name (e.g. Kermit)"
                className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus:border-[#D9531E] focus:outline-none"
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={newMemberRole}
                  onChange={(e) => setNewMemberRole(e.target.value)}
                  placeholder="Role (e.g. Co-founder)"
                  className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs focus:border-[#D9531E] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!newMemberName.trim()}
                  className="rounded-md bg-[#D9531E] px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-45"
                >
                  Add
                </button>
              </div>
            </form>
          </div>
        ) : null}

        {showNewTopic ? (
          <form
            onSubmit={(e) => void handleCreateTopic(e)}
            className="mt-2 space-y-2 rounded-lg border border-[#D9531E]/40 bg-[#D9531E]/[0.05] p-2.5 text-xs"
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">New collaboration topic</span>
              <button
                type="button"
                onClick={() => setShowNewTopic(false)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
            <input
              type="text"
              value={newTopicTitle}
              onChange={(e) => setNewTopicTitle(e.target.value)}
              placeholder="e.g. Frontdesk Dashboard Redesign"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
              autoFocus
            />
            <input
              type="text"
              value={newTopicDesc}
              onChange={(e) => setNewTopicDesc(e.target.value)}
              placeholder="Short context (optional)"
              className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
            />
            <div>
              <p className="mb-1 text-[10px] font-medium text-muted-foreground">Add teammates</p>
              <div className="flex flex-wrap gap-1">
                {members
                  .filter((m) => !m.isSelf)
                  .map((m) => {
                    const selected = newTopicMembers.includes(m.id)
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() =>
                          setNewTopicMembers((prev) =>
                            selected ? prev.filter((id) => id !== m.id) : [...prev, m.id]
                          )
                        }
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                          selected
                            ? 'border-[#D9531E] bg-[#D9531E]/20 text-foreground'
                            : 'border-border bg-background text-muted-foreground hover:text-foreground'
                        )}
                      >
                        <MemberAvatar member={m} size="xs" />
                        <span>{m.name}</span>
                      </button>
                    )
                  })}
                {members.filter((m) => !m.isSelf).length === 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setShowNewTopic(false)
                      setShowRoster(true)
                    }}
                    className="text-[11px] text-[#F97316] underline-offset-2 hover:underline"
                  >
                    + Add your first teammate (e.g. Kermit)
                  </button>
                ) : null}
              </div>
            </div>
            {liveSessions.length > 0 ? (
              <label className="block text-[10px] text-muted-foreground">
                Link AI chat
                <select
                  value={newTopicSessionId}
                  onChange={(e) => setNewTopicSessionId(e.target.value)}
                  className="mt-0.5 w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground focus:border-[#D9531E] focus:outline-none"
                >
                  <option value="">Latest active AI chat</option>
                  {liveSessions.map((s) => (
                    <option key={s.sessionId} value={s.sessionId}>
                      {s.agent}: {s.conversationName}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                checked={newTopicAutoResume}
                onChange={(e) => setNewTopicAutoResume(e.target.checked)}
                className="accent-[#D9531E]"
              />
              <Sparkles className="size-3 text-[#F97316]" />
              <span>Let AI wait and auto-resume on decisions</span>
            </label>
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setShowNewTopic(false)}
                className="rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!newTopicTitle.trim()}
                className="rounded-md bg-[#D9531E] px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-45"
              >
                Create Topic
              </button>
            </div>
          </form>
        ) : null}

        <div className="mt-2 flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter topics..."
              className="w-full rounded-md border border-border/80 bg-muted/20 py-1 pl-6 pr-2 text-[11px] text-foreground placeholder:text-muted-foreground focus:border-[#D9531E] focus:outline-none"
            />
          </div>
        </div>

        <div className="mt-1.5 flex items-center gap-1">
          {(['all', 'waiting', 'resolved'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={cn(
                'rounded-md px-2 py-0.5 text-[11px] font-medium capitalize transition-colors',
                filter === tab
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2 scrollbar-sleek">
        {filteredTopics.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border/80 px-4 py-10 text-center">
            <MessagesSquare className="size-7 text-muted-foreground/60" />
            <p className="mt-2 text-xs font-semibold text-foreground">No team topics yet</p>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              Create a topic like &quot;Frontdesk Dashboard Redesign&quot;, add your co-founder, and
              share /ui-explore artifacts to get decisions right back into your AI chat.
            </p>
            <button
              type="button"
              onClick={() => setShowNewTopic(true)}
              className="mt-3 inline-flex items-center gap-1 rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white"
            >
              <Plus className="size-3.5" />
              Create first topic
            </button>
          </div>
        ) : (
          filteredTopics.map((topic) => {
            const participants = members.filter((m) => topic.memberIds.includes(m.id))
            return (
              <div
                key={topic.id}
                role="button"
                tabIndex={0}
                onClick={() => void selectTopic(topic.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    void selectTopic(topic.id)
                  }
                }}
                className="group relative flex flex-col gap-1.5 rounded-lg border border-border/70 bg-card/50 p-2.5 text-left transition-colors hover:border-[#D9531E]/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {topic.unreadCount > 0 ? (
                      <span
                        className="size-2 shrink-0 rounded-full bg-[#D9531E]"
                        aria-label={`${topic.unreadCount} unread`}
                      />
                    ) : null}
                    <span className="truncate text-xs font-semibold text-foreground">
                      {topic.title}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <span className="text-[10px] text-muted-foreground">
                      {formatShortTime(topic.updatedAtMs)}
                    </span>
                    <button
                      type="button"
                      aria-label={`Delete ${topic.title}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        void deleteTopic(topic.id)
                      }}
                      className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                </div>

                {topic.lastMessagePreview ? (
                  <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                    {topic.lastMessagePreview}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                  <div className="flex items-center -space-x-1">
                    {participants.slice(0, 4).map((m) => (
                      <MemberAvatar
                        key={m.id}
                        member={m}
                        size="xs"
                        online={onlineUserIds.includes(m.id)}
                      />
                    ))}
                  </div>
                  <div className="flex items-center gap-1">
                    {topic.pendingDecisionCount > 0 ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[#D9531E]/18 px-1.5 py-0.5 text-[10px] font-medium text-[#FDBA74]">
                        <Clock className="size-2.5" />
                        {topic.pendingDecisionCount} waiting
                      </span>
                    ) : topic.status === 'resolved' ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                        <CheckCircle2 className="size-2.5" />
                        Decided
                      </span>
                    ) : null}
                    {topic.autoResumeAgent ? (
                      <span
                        className="inline-flex items-center rounded-full border border-border/70 bg-background/60 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                        title="Auto-resume AI enabled"
                      >
                        <Sparkles className="size-2.5 text-[#F97316]" />
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
