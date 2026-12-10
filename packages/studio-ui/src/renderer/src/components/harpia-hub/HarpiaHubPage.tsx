import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  CheckCircle2,
  Clock,
  Database,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  GitCompare,
  Layers,
  Link2,
  MessagesSquare,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  SquareDashedMousePointer,
  Trash2,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  CollabAttachment,
  CollabMessageRecord,
  DbDiagramResult,
  TeamMemberRecord,
  UiLintReport
} from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import {
  detectStudioArtifactKind,
  prestageArtifactPreview
} from '@/store/collab/ui-explore-parser'
import { useHarpiaHubStore } from '@/store/hub/harpia-hub-store'
import { getActiveHarpiaRuntimeClient } from '../../../../bridge/install-harpia-api'
import { useHarpiaTransport } from '../../../../bridge/transport-context'
import { MyDesignDraftsStrip } from '@/components/right-sidebar/team-collab/MyDesignDraftsStrip'
import { TeamDecisionCard } from '@/components/right-sidebar/team-collab/TeamDecisionCard'
import { TeamTopicComposer } from '@/components/right-sidebar/team-collab/TeamTopicComposer'

type TopicFilter = 'all' | 'waiting' | 'resolved'

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  const first = parts[0]
  if (!first) return '?'
  if (parts.length === 1) return first.slice(0, 2).toUpperCase()
  const last = parts[parts.length - 1] ?? first
  return `${first[0] ?? ''}${last[0] ?? ''}`.toUpperCase()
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

const EMPTY_HUB_MESSAGES: CollabMessageRecord[] = []

const MemberAvatar = memo(function MemberAvatar({
  member,
  size = 'sm',
  online
}: {
  member: TeamMemberRecord
  size?: 'xs' | 'sm' | 'md'
  online?: boolean
}): React.JSX.Element {
  return (
    <span className="relative inline-flex shrink-0">
      <span
        title={`${member.name}${member.role ? ` (${member.role})` : ''}${online ? ' - Online' : ''}`}
        style={{ backgroundColor: member.avatarColor }}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white ring-1 ring-background',
          size === 'xs'
            ? 'size-4 text-[9px]'
            : size === 'md'
              ? 'size-7 text-xs'
              : 'size-5 text-[10px]'
        )}
      >
        {initials(member.name)}
      </span>
      {online ? (
        <span className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-emerald-400 ring-1 ring-background" />
      ) : null}
    </span>
  )
})

const HubMessageAttachment = memo(function HubMessageAttachment({
  topicId,
  message,
  attachment,
  openNoteCount = 0
}: {
  topicId: string
  message: CollabMessageRecord
  attachment: CollabAttachment
  openNoteCount?: number
}): React.JSX.Element {
  const transport = useHarpiaTransport()
  const openArtifactViewer = useTeamCollabStore((s) => s.openArtifactViewer)

  if (attachment.kind === 'html-artifact') {
    const artKind = detectStudioArtifactKind(attachment.content)
    const isDb = artKind === 'db-diagram' || artKind === 'db-diff'
    const subtitle =
      artKind === 'db-diff'
        ? 'Before / After DB Diff'
        : artKind === 'db-diagram'
          ? 'Interactive DB ERD'
          : artKind === 'ui-explore'
            ? 'UI Variations Prototype'
            : artKind === 'ui-show'
              ? 'Current UI Preview'
              : 'Interactive HTML Preview'
    const initVariant = artKind === 'ui-explore' ? 1 : null
    return (
      <div className="mt-2 rounded-xl border border-border/80 bg-[#14171F] p-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className={cn(
                'flex size-9 shrink-0 items-center justify-center rounded-lg',
                isDb ? 'bg-sky-500/15 text-sky-400' : 'bg-[#D9531E]/15 text-[#F97316]'
              )}
            >
              {isDb ? <Database className="size-4.5" /> : <Layers className="size-4.5" />}
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-foreground">{attachment.title}</p>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{subtitle}</span>
                {openNoteCount > 0 ? (
                  <span className="inline-flex items-center gap-1 rounded bg-[#D9531E]/20 px-1.5 py-0.5 text-[11px] font-medium text-[#FDBA74]">
                    <SquareDashedMousePointer className="size-3" />
                    {openNoteCount} spatial note{openNoteCount === 1 ? '' : 's'}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
          <button
            type="button"
            onMouseEnter={() =>
              prestageArtifactPreview(transport, attachment.content, initVariant)
            }
            onFocus={() => prestageArtifactPreview(transport, attachment.content, initVariant)}
            onClick={() => openArtifactViewer(topicId, message, attachment.id, initVariant)}
            className="shrink-0 rounded-lg bg-[#D9531E] px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-95"
          >
            {message.decision ? 'Inspect & Review' : 'Open & Annotate'}
          </button>
        </div>
      </div>
    )
  }

  if (attachment.kind === 'image' && (attachment.content || attachment.url)) {
    const src = attachment.content ?? attachment.url ?? ''
    return (
      <figure className="mt-2 overflow-hidden rounded-xl border border-border/80 bg-muted/20">
        <img
          src={src}
          alt={attachment.title}
          onClick={() => openArtifactViewer(topicId, message, attachment.id, null)}
          className="max-h-72 w-full cursor-pointer object-contain bg-black/30 transition-opacity hover:opacity-90"
          loading="lazy"
        />
        <figcaption className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-muted-foreground">
          <span className="truncate">{attachment.title}</span>
          <button
            type="button"
            onClick={() => openArtifactViewer(topicId, message, attachment.id, null)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background/70 px-2 py-0.5 text-[11px] font-medium text-foreground hover:border-[#D9531E]/60"
          >
            <SquareDashedMousePointer className="size-3 text-[#F97316]" />
            {openNoteCount > 0 ? `Annotate (${openNoteCount})` : 'Annotate'}
          </button>
        </figcaption>
      </figure>
    )
  }

  if (attachment.kind === 'video' && (attachment.content || attachment.url)) {
    const src = attachment.content ?? attachment.url ?? ''
    return (
      <div className="mt-2 overflow-hidden rounded-xl border border-border/80 bg-black">
        <video src={src} controls className="max-h-72 w-full" preload="metadata" />
        <p className="bg-muted/20 px-3 py-1 text-xs text-muted-foreground">{attachment.title}</p>
      </div>
    )
  }

  if (attachment.kind === 'link' && attachment.url) {
    return (
      <a
        href={attachment.url}
        target="_blank"
        rel="noreferrer"
        className="mt-2 flex items-center gap-2 rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs text-foreground transition-colors hover:border-[#D9531E]/60"
      >
        <Link2 className="size-3.5 shrink-0 text-[#F97316]" />
        <span className="min-w-0 flex-1 truncate">{attachment.title || attachment.url}</span>
        <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
      </a>
    )
  }

  return (
    <div className="mt-2 flex items-center gap-2 rounded-lg border border-border/80 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
      {attachment.kind === 'markdown-artifact' ? (
        <FileCode2 className="size-3.5 shrink-0 text-[#F97316]" />
      ) : (
        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate">{attachment.title}</span>
    </div>
  )
})

export function HarpiaHubPage(): React.JSX.Element {
  const transport = useHarpiaTransport()
  const activeWorktreeId = useAppStore((s) => s.activeWorktreeId)

  const handleOpenHubSettings = (): void => {
    const app = useAppStore.getState()
    app.openSettingsTarget({ pane: 'harpia-hub', repoId: null })
    app.openSettingsPage()
  }

  const members = useTeamCollabStore((s) => s.members)
  const topics = useTeamCollabStore((s) => s.topics)
  const activeTopicId = useTeamCollabStore((s) => s.activeTopicId)
  const activeMessages = useTeamCollabStore((s) =>
    s.activeTopicId ? (s.messagesByTopic[s.activeTopicId] ?? EMPTY_HUB_MESSAGES) : EMPTY_HUB_MESSAGES
  )
  const annotationsByMessage = useTeamCollabStore((s) => s.annotationsByMessage)
  const hydrated = useTeamCollabStore((s) => s.hydrated)
  const loading = useTeamCollabStore((s) => s.loading)
  const hydrate = useTeamCollabStore((s) => s.hydrate)
  const selectTopic = useTeamCollabStore((s) => s.selectTopic)
  const loadMessages = useTeamCollabStore((s) => s.loadMessages)
  const createTopic = useTeamCollabStore((s) => s.createTopic)
  const updateTopic = useTeamCollabStore((s) => s.updateTopic)
  const deleteTopic = useTeamCollabStore((s) => s.deleteTopic)
  const upsertMember = useTeamCollabStore((s) => s.upsertMember)
  const openArtifactViewer = useTeamCollabStore((s) => s.openArtifactViewer)

  const hubConnection = useHarpiaHubStore((s) => s.connection)
  const hubConnectionState = useHarpiaHubStore((s) => s.connectionState)
  const hubPqStatus = useHarpiaHubStore((s) => s.pqStatus)
  const hubOnlineUserIds = useHarpiaHubStore((s) => s.onlineUserIds)
  const hubHostStatus = useHarpiaHubStore((s) => s.hostStatus)
  const openHubModal = useHarpiaHubStore((s) => s.openModal)

  const [filter, setFilter] = useState<TopicFilter>('all')
  const [search, setSearch] = useState('')
  const [showNewTopic, setShowNewTopic] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([])
  const [creatingTopic, setCreatingTopic] = useState(false)

  const [showTopicMembers, setShowTopicMembers] = useState(false)
  const [newMemberName, setNewMemberName] = useState('')
  const [showDbQuickForm, setShowDbQuickForm] = useState(false)
  const [dbQuickBeforeRef, setDbQuickBeforeRef] = useState('')
  const [dbQuickPath, setDbQuickPath] = useState('')
  const [dbQuickBusy, setDbQuickBusy] = useState(false)
  const [lintQuickBusy, setLintQuickBusy] = useState(false)

  const messagesEndRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!hydrated) {
      void hydrate(null)
    }
  }, [hydrated, hydrate])

  const activeTopic = useMemo(
    () => topics.find((t) => t.id === activeTopicId) ?? null,
    [topics, activeTopicId]
  )

  const membersById = useMemo(
    () => new Map(members.map((m) => [m.id, m])),
    [members]
  )

  const onlineUserSet = useMemo(() => new Set(hubOnlineUserIds), [hubOnlineUserIds])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [activeMessages.length, activeTopicId])

  const filteredTopics = useMemo(() => {
    const q = search.trim().toLowerCase()
    return topics.filter((t) => {
      if (filter === 'waiting' && t.pendingDecisionCount === 0) return false
      if (filter === 'resolved' && t.pendingDecisionCount > 0) return false
      if (!q) return true
      return (
        t.title.toLowerCase().includes(q) ||
        (t.description ?? '').toLowerCase().includes(q)
      )
    })
  }, [topics, filter, search])

  const pendingReviewTopics = useMemo(
    () => topics.filter((t) => t.pendingDecisionCount > 0),
    [topics]
  )

  const liveSessions = useMemo(() => {
    const runtimeClient = getActiveHarpiaRuntimeClient()
    return runtimeClient ? runtimeClient.agentSessions.listLiveSessions() : []
  }, [activeTopicId, activeMessages.length])

  const handleCreateTopic = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!newTitle.trim()) {
      toast.error('Enter a topic title')
      return
    }
    setCreatingTopic(true)
    try {
      const defaultMembers =
        selectedMemberIds.length > 0 ? selectedMemberIds : members.map((m) => m.id)
      const created = await createTopic({
        title: newTitle.trim(),
        description: newDesc.trim() || null,
        memberIds: defaultMembers,
        workspaceId: activeWorktreeId ?? null,
        linkedSessionId: liveSessions[0]?.sessionId ?? null,
        autoResumeAgent: true
      })
      setNewTitle('')
      setNewDesc('')
      setSelectedMemberIds([])
      setShowNewTopic(false)
      if (created) {
        await selectTopic(created.id)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create topic')
    } finally {
      setCreatingTopic(false)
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
      toast.error(err instanceof Error ? err.message : 'Could not update participants')
    }
  }

  const handleAddMember = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!newMemberName.trim()) return
    try {
      const added = await upsertMember({
        id: null,
        name: newMemberName.trim(),
        handle: null,
        role: 'Reviewer',
        avatarColor: null,
        isSelf: false
      })
      setNewMemberName('')
      if (added) {
        if (activeTopic && !activeTopic.memberIds.includes(added.id)) {
          await toggleTopicMember(added.id)
        }
        toast.success(`Added ${added.name}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add teammate')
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
        linkedSessionId: sessionId || null,
        autoResumeAgent: null
      })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not link AI session')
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
      toast.error(err instanceof Error ? err.message : 'Could not toggle auto-resume')
    }
  }

  const triggerStudioPrompt = async (
    kind: 'ui-show' | 'ui-explore' | 'db-diagram'
  ): Promise<void> => {
    if (!activeTopic) return
    const runtimeClient = getActiveHarpiaRuntimeClient()
    if (!runtimeClient) {
      toast.error('No active AI runtime available')
      return
    }
    const targetSessionId =
      activeTopic.linkedSessionId &&
      runtimeClient.agentSessions.hasSession(activeTopic.linkedSessionId)
        ? activeTopic.linkedSessionId
        : liveSessions[0]?.sessionId
    if (!targetSessionId) {
      toast.error('Open an AI chat session in a workspace first to generate with AI')
      return
    }
    const prompt =
      kind === 'ui-show'
        ? `Use Harpia's native UI Studio (harpia_studio_playbook id="ui-show" + harpia_studio_ui_build_show) to render an interactive, faithful HTML preview of the current UI for "${activeTopic.title}" directly from real source code (no emulator needed), and share it directly to Harpia Collab topic "${activeTopic.title}" (shareTopicId: "${activeTopic.id}", askDecision: true).`
        : kind === 'ui-explore'
          ? `Use Harpia's native UI Studio (harpia_studio_playbook id="ui-explore" + harpia_studio_ui_build_explore) to build 3 genuinely divergent interactive HTML design variations for "${activeTopic.title}", and share it directly to Harpia Collab topic "${activeTopic.title}" (shareTopicId: "${activeTopic.id}", askDecision: true).`
          : `Use Harpia's native Database Diagrams engine (harpia_studio_playbook id="db-diagram" + harpia_studio_db_introspect + harpia_studio_db_diagram) to design or diff the database schema for "${activeTopic.title}", and share it directly to Harpia Collab topic "${activeTopic.title}" (shareTopicId: "${activeTopic.id}", askDecision: true).`
    try {
      await runtimeClient.agentSessions.sendTurn({ sessionId: targetSessionId, text: prompt })
      toast.success('Sent native Studio request to your linked AI session')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send request to AI chat')
    }
  }

  const handleInstantDbScanShare = async (): Promise<void> => {
    if (!activeTopic) return
    if (!transport) {
      toast.error('Harpia runtime transport unavailable')
      return
    }
    setDbQuickBusy(true)
    try {
      const res = await transport.call<DbDiagramResult>('studio.db.renderDiagram', {
        title: `${activeTopic.title} - DB Schema`,
        workspaceId: activeWorktreeId ?? null,
        path: dbQuickPath.trim() || null,
        beforeGitRef: dbQuickBeforeRef.trim() || null,
        shareTopicId: activeTopic.id,
        askDecision: true
      })
      await loadMessages(activeTopic.id)
      setShowDbQuickForm(false)
      toast.success(
        res.mode === 'diff'
          ? `Shared Before/After DB diff (${res.tableCount} tables)`
          : `Shared interactive DB ERD (${res.tableCount} tables)`
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not scan database schema')
    } finally {
      setDbQuickBusy(false)
    }
  }

  const handleInstantUiLint = async (): Promise<void> => {
    if (!transport) {
      toast.error('Harpia runtime transport unavailable')
      return
    }
    setLintQuickBusy(true)
    try {
      const report = await transport.call<UiLintReport>('studio.ui.lint', {
        workspaceId: activeWorktreeId ?? null,
        gitDiff: true,
        files: [],
        radiusScale: []
      })
      if (report.passed && report.warningCount === 0) {
        toast.success(`UI Lint PASS (${report.filesScanned} changed file(s), 0 issues)`)
      } else if (report.passed) {
        toast.info(`UI Lint PASS with ${report.warningCount} warning(s)`)
      } else {
        toast.error(
          `UI Lint FAIL: ${report.errorCount} error(s), ${report.warningCount} warning(s).`
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'UI lint failed')
    } finally {
      setLintQuickBusy(false)
    }
  }

  const topicMembers = activeTopic
    ? members.filter((m) => activeTopic.memberIds.includes(m.id))
    : []

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col bg-background text-foreground"
      data-testid="harpia-hub-full-page"
    >
      {/* Top Global Harpia Hub Header */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-card/50 px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#D9531E]/15 text-[#F97316]">
            <Radio className="size-4.5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-sm font-semibold text-foreground">Harpia Hub</h1>
              {hubConnection ? (
                <span
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium',
                    hubConnectionState === 'connected'
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                      : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                  )}
                >
                  {hubConnectionState === 'connected' ? (
                    <Wifi className="size-3" />
                  ) : (
                    <WifiOff className="size-3" />
                  )}
                  <span>{hubConnection.hubName}</span>
                  {hubPqStatus?.pqChannelActive ? (
                    <span className="inline-flex items-center gap-0.5 border-l border-emerald-500/30 pl-1.5 text-[10px] text-emerald-200">
                      <ShieldCheck className="size-3" />
                      PQ
                    </span>
                  ) : null}
                </span>
              ) : (
                <span className="rounded-full border border-border bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground">
                  Local Only
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Team topics, interactive UI reviews, spatial annotations, and Database Diagrams -
              works with or without a repository open.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {members.length > 0 ? (
            <div className="hidden items-center gap-1.5 rounded-lg border border-border/70 bg-background/60 px-2.5 py-1 md:flex">
              <div className="flex -space-x-1.5">
                {members.slice(0, 6).map((m) => (
                    <MemberAvatar
                      key={m.id}
                      member={m}
                      size="sm"
                      online={onlineUserSet.has(m.id)}
                    />
                ))}
              </div>
              <span className="text-[11px] text-muted-foreground">
                {hubConnection
                  ? `${Math.max(1, hubOnlineUserIds.length)} online`
                  : `${members.length} local`}
              </span>
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => void hydrate(null)}
            title="Refresh topics"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            Refresh
          </button>

          <button
            type="button"
            onClick={() => openHubModal(hubConnection ? 'team' : 'connect')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-95"
          >
            {hubConnection ? <Users className="size-3.5" /> : <Server className="size-3.5" />}
            {hubConnection ? 'Team & Invites' : 'Join / Host Team'}
          </button>

          <button
            type="button"
            onClick={handleOpenHubSettings}
            title="Open Harpia Hub Settings"
            className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground transition-colors hover:text-foreground"
          >
            <Settings className="size-3.5" />
          </button>
        </div>
      </header>

      {/* Main 2-Column Body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Topics Rail */}
        <aside className="flex w-[310px] shrink-0 flex-col border-r border-border bg-card/30">
          <div className="space-y-2 border-b border-border p-3">
            <MyDesignDraftsStrip />
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search topics..."
                  className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-2.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
                />
              </div>
              <button
                type="button"
                onClick={() => setShowNewTopic((v) => !v)}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[#D9531E] px-2.5 text-xs font-semibold text-white transition-opacity hover:opacity-95"
              >
                <Plus className="size-3.5" />
                New
              </button>
            </div>

            <div className="grid grid-cols-3 gap-1 rounded-lg border border-border/70 bg-background/60 p-0.5 text-[11px]">
              {(
                [
                  { id: 'all', label: `All (${topics.length})` },
                  { id: 'waiting', label: `Review (${pendingReviewTopics.length})` },
                  { id: 'resolved', label: 'Done' }
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={cn(
                    'rounded-md py-1 font-medium transition-colors',
                    filter === tab.id
                      ? 'bg-[#D9531E]/20 text-[#FDBA74]'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {showNewTopic ? (
              <form
                onSubmit={(e) => void handleCreateTopic(e)}
                className="space-y-2 rounded-lg border border-border bg-card p-2.5"
              >
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Topic title (e.g. Packages Screen Redesign)"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
                />
                <input
                  type="text"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Short context (optional)"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
                />
                {members.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {members.map((m) => {
                      const picked =
                        selectedMemberIds.length === 0 || selectedMemberIds.includes(m.id)
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() =>
                            setSelectedMemberIds((prev) => {
                              const base = prev.length === 0 ? members.map((x) => x.id) : prev
                              return base.includes(m.id)
                                ? base.filter((id) => id !== m.id)
                                : [...base, m.id]
                            })
                          }
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px]',
                            picked
                              ? 'border-[#D9531E]/60 bg-[#D9531E]/15 text-foreground'
                              : 'border-border text-muted-foreground'
                          )}
                        >
                          <MemberAvatar member={m} size="xs" />
                          {m.name}
                        </button>
                      )
                    })}
                  </div>
                ) : null}
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowNewTopic(false)}
                    className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={creatingTopic}
                    className="rounded-md bg-[#D9531E] px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-60"
                  >
                    {creatingTopic ? 'Creating...' : 'Create Topic'}
                  </button>
                </div>
              </form>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2.5 scrollbar-sleek">
            {filteredTopics.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border p-5 text-center text-xs text-muted-foreground">
                {topics.length === 0
                  ? hubConnection
                    ? 'No team topics yet. Create one or wait for a teammate to share a review.'
                    : 'Join a Harpia Hub Team to see shared design reviews and DB diagrams here.'
                  : 'No topics match your filter.'}
              </div>
            ) : (
              filteredTopics.map((t) => {
                const isSelected = t.id === activeTopicId
                const participants = members.filter((m) => t.memberIds.includes(m.id))
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => void selectTopic(t.id)}
                    className={cn(
                      'w-full rounded-xl border p-3 text-left transition-colors',
                      isSelected
                        ? 'border-[#D9531E]/70 bg-[#D9531E]/10'
                        : 'border-border/70 bg-card/50 hover:border-border hover:bg-card'
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="truncate text-xs font-semibold text-foreground">{t.title}</p>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {formatShortTime(t.lastMessageAtMs ?? t.updatedAtMs)}
                      </span>
                    </div>
                    {t.description ? (
                      <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">
                        {t.description}
                      </p>
                    ) : null}
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <div className="flex -space-x-1">
                        {participants.slice(0, 4).map((m) => (
                          <MemberAvatar
                            key={m.id}
                            member={m}
                            size="xs"
                            online={hubOnlineUserIds.includes(m.id)}
                          />
                        ))}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {t.pendingDecisionCount > 0 ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                            <Clock className="size-2.5" />
                            {t.pendingDecisionCount} pending
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-0.5 text-[10px] text-emerald-400/80">
                            <CheckCircle2 className="size-2.5" />
                          </span>
                        )}
                        {t.unreadCount > 0 ? (
                          <span className="rounded-full bg-[#D9531E] px-1.5 py-0.5 text-[10px] font-bold text-white">
                            {t.unreadCount}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </aside>

        {/* Right Main Thread / Hub Home */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
          {!activeTopic ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto p-8">
              <div className="w-full max-w-2xl space-y-6">
                {!hubConnection ? (
                  <div className="rounded-2xl border border-border bg-card/70 p-6 text-center">
                    <span className="mx-auto inline-flex size-12 items-center justify-center rounded-2xl bg-[#D9531E]/15 text-[#F97316]">
                      <Radio className="size-6" />
                    </span>
                    <h2 className="mt-3 text-lg font-semibold text-foreground">
                      Connect to your Team&apos;s Harpia Hub
                    </h2>
                    <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
                      Review interactive mobile &amp; web UI previews, circle areas to drop notes,
                      inspect Before/After Database Diagrams, and send signed decisions - no
                      repository or emulator needed.
                    </p>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                      <button
                        type="button"
                        onClick={() => openHubModal('connect')}
                        className="inline-flex items-center gap-2 rounded-lg bg-[#D9531E] px-4 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-95"
                      >
                        <Wifi className="size-3.5" />
                        Join Team with Invite Link
                      </button>
                      <button
                        type="button"
                        onClick={() => openHubModal('host')}
                        className="inline-flex items-center gap-2 rounded-lg border border-border bg-background px-4 py-2 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                      >
                        <Server className="size-3.5 text-[#F97316]" />
                        {hubHostStatus?.running ? 'Manage Local Hub' : 'Host Hub on this PC'}
                      </button>
                    </div>
                  </div>
                ) : null}

                {pendingReviewTopics.length > 0 ? (
                  <div className="space-y-2.5">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-300">
                      Needs Your Review ({pendingReviewTopics.length})
                    </h3>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {pendingReviewTopics.map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => void selectTopic(t.id)}
                          className="rounded-xl border border-amber-500/35 bg-amber-500/[0.06] p-4 text-left transition-colors hover:border-amber-400/60"
                        >
                          <p className="text-sm font-semibold text-foreground">{t.title}</p>
                          {t.description ? (
                            <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                              {t.description}
                            </p>
                          ) : null}
                          <p className="mt-2.5 text-xs font-semibold text-amber-300">
                            {t.pendingDecisionCount} decision(s) waiting - Open Review
                          </p>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : hubConnection ? (
                  <div className="rounded-2xl border border-dashed border-border p-10 text-center">
                    <MessagesSquare className="mx-auto size-8 text-muted-foreground/60" />
                    <p className="mt-3 text-sm font-medium text-foreground">
                      Select a topic on the left or start a new one
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Every UI preview, design variation, and Database Diagram shared by your team
                      appears here in real time.
                    </p>
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              {/* Active Topic Header */}
              <div className="shrink-0 space-y-2.5 border-b border-border bg-card/35 px-5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-base font-semibold text-foreground">
                      {activeTopic.title}
                    </h2>
                    {activeTopic.description ? (
                      <p className="truncate text-xs text-muted-foreground">
                        {activeTopic.description}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowTopicMembers((v) => !v)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-muted"
                    >
                      <div className="flex -space-x-1">
                        {topicMembers.slice(0, 4).map((m) => (
                          <MemberAvatar
                            key={m.id}
                            member={m}
                            size="xs"
                            online={hubOnlineUserIds.includes(m.id)}
                          />
                        ))}
                      </div>
                      <UserPlus className="size-3.5 text-muted-foreground" />
                    </button>

                    {liveSessions.length > 0 ? (
                      <>
                        <div className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1 text-xs">
                          <Bot className="size-3.5 text-[#F97316]" />
                          <select
                            value={activeTopic.linkedSessionId ?? ''}
                            onChange={(e) => void updateTopicLinkedSession(e.target.value)}
                            aria-label="Linked AI session"
                            className="max-w-[160px] truncate bg-transparent text-xs text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
                          >
                            <option value="">No AI linked</option>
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
                            'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium',
                            activeTopic.autoResumeAgent
                              ? 'bg-[#D9531E]/20 text-[#FDBA74] ring-1 ring-[#D9531E]/40'
                              : 'bg-muted text-muted-foreground'
                          )}
                        >
                          <Sparkles className="size-3" />
                          {activeTopic.autoResumeAgent ? 'Auto-resume ON' : 'Auto-resume OFF'}
                        </button>
                      </>
                    ) : null}

                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`Delete topic "${activeTopic.title}"?`)) {
                          void deleteTopic(activeTopic.id)
                        }
                      }}
                      title="Delete topic"
                      className="inline-flex size-7 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground hover:text-rose-400"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>

                {showTopicMembers ? (
                  <div className="rounded-lg border border-border bg-background/80 p-3 text-xs">
                    <div className="flex flex-wrap gap-1.5">
                      {members.map((m) => {
                        const active = activeTopic.memberIds.includes(m.id)
                        return (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => void toggleTopicMember(m.id)}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs',
                              active
                                ? 'border-[#D9531E]/60 bg-[#D9531E]/15 text-foreground'
                                : 'border-border text-muted-foreground'
                            )}
                          >
                            <MemberAvatar member={m} size="xs" />
                            {m.name}
                          </button>
                        )
                      })}
                    </div>
                    <form onSubmit={(e) => void handleAddMember(e)} className="mt-2 flex gap-2">
                      <input
                        type="text"
                        value={newMemberName}
                        onChange={(e) => setNewMemberName(e.target.value)}
                        placeholder="Add participant name..."
                        className="h-7 flex-1 rounded-md border border-border bg-background px-2.5 text-xs focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
                      />
                      <button
                        type="submit"
                        className="rounded-md bg-[#D9531E] px-2.5 py-1 text-xs font-semibold text-white"
                      >
                        Add
                      </button>
                    </form>
                  </div>
                ) : null}

                {/* Developer Studio Bar (only shown when local workspace or AI session is active) */}
                {activeWorktreeId || liveSessions.length > 0 ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void triggerStudioPrompt('ui-show')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:border-[#D9531E]/60"
                      >
                        <Eye className="size-3.5 text-[#F97316]" />
                        Preview UI
                      </button>
                      <button
                        type="button"
                        onClick={() => void triggerStudioPrompt('ui-explore')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:border-[#D9531E]/60"
                      >
                        <Layers className="size-3.5 text-[#F97316]" />
                        3 Variations
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowDbQuickForm((v) => !v)}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium',
                          showDbQuickForm
                            ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                            : 'border-border bg-background text-foreground hover:border-sky-500/60'
                        )}
                      >
                        <Database className="size-3.5 text-sky-400" />
                        DB Diagram
                      </button>
                      <button
                        type="button"
                        disabled={lintQuickBusy}
                        onClick={() => void handleInstantUiLint()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:border-[#D9531E]/60 disabled:opacity-60"
                      >
                        <ShieldAlert className="size-3.5 text-amber-400" />
                        {lintQuickBusy ? 'Linting...' : 'UI Lint'}
                      </button>
                    </div>

                    {showDbQuickForm ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-sky-500/35 bg-sky-500/5 p-2.5 text-xs">
                        <input
                          type="text"
                          value={dbQuickPath}
                          onChange={(e) => setDbQuickPath(e.target.value)}
                          placeholder="Schema subdir (optional)"
                          className="h-7 w-44 rounded border border-border bg-background px-2 text-xs focus:border-sky-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/40"
                        />
                        <input
                          type="text"
                          value={dbQuickBeforeRef}
                          onChange={(e) => setDbQuickBeforeRef(e.target.value)}
                          placeholder="Before Git ref (e.g. main)"
                          className="h-7 w-44 rounded border border-border bg-background px-2 text-xs focus:border-sky-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/40"
                        />
                        <button
                          type="button"
                          disabled={dbQuickBusy}
                          onClick={() => void handleInstantDbScanShare()}
                          className="inline-flex h-7 items-center gap-1 rounded bg-sky-600 px-3 text-xs font-semibold text-white disabled:opacity-60"
                        >
                          <GitCompare className="size-3.5" />
                          {dbQuickBusy ? 'Scanning...' : 'Scan & Share'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setShowDbQuickForm(false)
                            void triggerStudioPrompt('db-diagram')
                          }}
                          className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2.5 text-xs font-medium"
                        >
                          <Bot className="size-3.5 text-sky-400" />
                          Ask AI
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowDbQuickForm(false)}
                          className="ml-auto text-muted-foreground hover:text-foreground"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Messages Feed */}
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 scrollbar-sleek">
                <div className="mx-auto max-w-3xl space-y-4">
                  {activeMessages.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border p-10 text-center text-xs text-muted-foreground">
                      No messages in this topic yet. Share a UI preview, design variation, DB
                      diagram, image, or question below.
                    </div>
                  ) : (
                    activeMessages.map((msg) => {
                      const member = msg.senderMemberId
                        ? (membersById.get(msg.senderMemberId) ?? null)
                        : null
                      const htmlAttachment = msg.attachments.find((a) => a.kind === 'html-artifact')
                      const msgOpenNotes = (annotationsByMessage[msg.id] ?? []).filter(
                        (a) => a.status === 'open'
                      )
                      return (
                        <article
                          key={msg.id}
                          className="rounded-xl border border-border/70 bg-card/60 p-4 text-sm"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              {member ? (
                                <MemberAvatar
                                  member={member}
                                  size="sm"
                                  online={onlineUserSet.has(member.id)}
                                />
                              ) : (
                                <span className="inline-flex size-5 items-center justify-center rounded-full bg-[#D9531E]/20 text-[10px] font-bold text-[#FDBA74]">
                                  {initials(msg.senderName)}
                                </span>
                              )}
                              <span className="text-xs font-semibold text-foreground">
                                {msg.senderName}
                              </span>
                              {msg.senderKind === 'agent' ? (
                                <span className="rounded bg-[#D9531E]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#FDBA74]">
                                  AI
                                </span>
                              ) : null}
                            </div>
                            <span className="text-[11px] text-muted-foreground">
                              {formatShortTime(msg.createdAtMs)}
                            </span>
                          </div>

                          {msg.body ? (
                            <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-foreground/95">
                              {msg.body}
                            </p>
                          ) : null}

                          {msg.attachments.map((att) => (
                            <HubMessageAttachment
                              key={att.id}
                              topicId={activeTopic.id}
                              message={msg}
                              attachment={att}
                              openNoteCount={
                                msgOpenNotes.filter((n) => n.attachmentId === att.id).length
                              }
                            />
                          ))}

                          {msg.decision ? (
                            <TeamDecisionCard
                              decision={msg.decision}
                              members={members}
                              topicTitle={activeTopic.title}
                              hasHtmlArtifact={Boolean(htmlAttachment)}
                              openAnnotationCount={msgOpenNotes.length}
                              onOpenArtifact={
                                htmlAttachment
                                  ? (variant) =>
                                      openArtifactViewer(
                                        activeTopic.id,
                                        msg,
                                        htmlAttachment.id,
                                        variant ?? null
                                      )
                                  : undefined
                              }
                            />
                          ) : null}
                        </article>
                      )
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>
              </div>

              {/* Bottom Composer */}
              <div className="shrink-0 border-t border-border bg-card/30 px-5 py-2">
                <div className="mx-auto max-w-3xl">
                  <TeamTopicComposer topic={activeTopic} members={members} />
                </div>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  )
}

export default HarpiaHubPage
