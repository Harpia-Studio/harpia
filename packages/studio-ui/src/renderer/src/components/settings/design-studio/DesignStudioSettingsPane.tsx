import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Eye,
  GitCompare,
  Layers,
  Palette,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wand2
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  DbDiagramResult,
  StudioPlaybookDetail,
  StudioPlaybookId,
  StudioPlaybookSummary,
  StudioSyncResult,
  UiLintReport
} from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import {
  getCachedStagedPreviewUrl,
  stagePreviewHtmlCached
} from '@/store/collab/ui-explore-parser'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'

type StudioTab = 'engines' | 'ui-lint' | 'db-diagrams'

export function DesignStudioSettingsPane(): React.JSX.Element {
  const transport = useHarpiaTransport()
  const activeWorktreeId = useAppStore((s) => s.activeWorktreeId)
  const openShareModal = useTeamCollabStore((s) => s.openShareModal)

  const [activeTab, setActiveTab] = useState<StudioTab>('engines')
  const [playbooks, setPlaybooks] = useState<StudioPlaybookSummary[]>([])
  const [loadingPlaybooks, setLoadingPlaybooks] = useState(true)
  const [expandedId, setExpandedId] = useState<StudioPlaybookId | null>(null)
  const [playbookDetail, setPlaybookDetail] = useState<Record<string, StudioPlaybookDetail>>({})
  const [syncingSkills, setSyncingSkills] = useState(false)
  const [syncResult, setSyncResult] = useState<StudioSyncResult | null>(null)

  // UI Slop Linter state
  const [lintPath, setLintPath] = useState('')
  const [lintGitOnly, setLintGitOnly] = useState(true)
  const [lintRadius, setLintRadius] = useState('')
  const [runningLint, setRunningLint] = useState(false)
  const [lintReport, setLintReport] = useState<UiLintReport | null>(null)
  const [lintError, setLintError] = useState<string | null>(null)

  // Database Diagrams state
  const [dbTitle, setDbTitle] = useState('Workspace Database Schema')
  const [dbPath, setDbPath] = useState('')
  const [dbBeforeRef, setDbBeforeRef] = useState('')
  const [buildingDb, setBuildingDb] = useState(false)
  const [dbResult, setDbResult] = useState<DbDiagramResult | null>(null)
  const [dbError, setDbError] = useState<string | null>(null)
  const [dbPreviewUrl, setDbPreviewUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!dbResult?.html || !transport) {
      setDbPreviewUrl(null)
      return
    }
    const cached = getCachedStagedPreviewUrl(dbResult.html)
    if (cached) {
      setDbPreviewUrl(cached)
      return
    }
    let cancelled = false
    setDbPreviewUrl(null)
    void stagePreviewHtmlCached(transport, dbResult.html).then((url) => {
      if (!cancelled) {
        setDbPreviewUrl(url)
      }
    })
    return () => {
      cancelled = true
    }
  }, [dbResult?.html, transport])

  const loadPlaybooks = useCallback(async () => {
    if (!transport) {
      setLoadingPlaybooks(false)
      return
    }
    setLoadingPlaybooks(true)
    try {
      const list = await transport.call<StudioPlaybookSummary[]>('studio.playbook.list', {})
      setPlaybooks(list)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load Harpia Studio engines')
    } finally {
      setLoadingPlaybooks(false)
    }
  }, [transport])

  useEffect(() => {
    void loadPlaybooks()
  }, [loadPlaybooks])

  const handleTogglePlaybook = async (id: StudioPlaybookId): Promise<void> => {
    if (expandedId === id) {
      setExpandedId(null)
      return
    }
    setExpandedId(id)
    if (!playbookDetail[id]) {
      if (!transport) return
      try {
        const detail = await transport.call<StudioPlaybookDetail>('studio.playbook.get', { id })
        setPlaybookDetail((prev) => ({ ...prev, [id]: detail }))
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not load playbook details')
      }
    }
  }

  const handleSyncSkills = async (): Promise<void> => {
    if (!transport) {
      toast.error('Harpia runtime transport unavailable')
      return
    }
    setSyncingSkills(true)
    try {
      const res = await transport.call<StudioSyncResult>('studio.skills.sync', {})
      setSyncResult(res)
      toast.success(`Synced ${res.syncedSkills.length} native Harpia Studio packs to detected agents`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to sync native Studio packs')
    } finally {
      setSyncingSkills(false)
    }
  }

  const handleRunLint = async (): Promise<void> => {
    if (!transport) {
      setLintError('Harpia runtime transport unavailable')
      return
    }
    setRunningLint(true)
    setLintError(null)
    try {
      const radiusScale = lintRadius
        .split(',')
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n >= 0)
      const report = await transport.call<UiLintReport>('studio.ui.lint', {
        workspaceId: activeWorktreeId ?? null,
        path: lintPath.trim() || null,
        files: [],
        gitDiff: lintGitOnly,
        radiusScale,
        failOn: 'error'
      })
      setLintReport(report)
    } catch (err) {
      setLintError(err instanceof Error ? err.message : 'UI lint run failed')
    } finally {
      setRunningLint(false)
    }
  }

  const handleGenerateDbDiagram = async (): Promise<void> => {
    if (!transport) {
      setDbError('Harpia runtime transport unavailable')
      return
    }
    setBuildingDb(true)
    setDbError(null)
    try {
      const res = await transport.call<DbDiagramResult>('studio.db.renderDiagram', {
        title: dbTitle.trim() || 'Workspace Database Schema',
        workspaceId: activeWorktreeId ?? null,
        path: dbPath.trim() || null,
        beforeGitRef: dbBeforeRef.trim() || null,
        askDecision: false
      })
      setDbResult(res)
      if (res.tableCount === 0) {
        toast.info('No SQL, TypeORM, Prisma, or Drizzle tables found in the scanned path')
      } else {
        toast.success(
          res.mode === 'diff'
            ? `Generated Before/After DB diff (${res.tableCount} tables)`
            : `Generated interactive DB ERD (${res.tableCount} tables)`
        )
      }
    } catch (err) {
      setDbError(err instanceof Error ? err.message : 'Could not build database diagram')
    } finally {
      setBuildingDb(false)
    }
  }

  const handleShareDbToCollab = (): void => {
    if (!dbResult) return
    const isDiff = dbResult.mode === 'diff'
    openShareModal({
      sourceLabel: dbResult.title,
      body: isDiff
        ? `Please review this Before -> After database schema diff for "${dbResult.title}" (${dbResult.diff?.risks.length ?? 0} risk flag(s)). Select any table or column to drop spatial notes.`
        : `Please review this interactive database ERD for "${dbResult.title}" (${dbResult.tableCount} tables, ${dbResult.relationCount} relations). Drop spatial notes on any table or column.`,
      attachments: [
        {
          kind: 'html-artifact',
          title: `${dbResult.title}.html`,
          mimeType: 'text/html',
          content: dbResult.html,
          url: null,
          artifactId: null,
          sourcePath: dbResult.outPath ?? null
        }
      ],
      suggestedQuestion: isDiff
        ? `Approve the Before -> After schema changes for "${dbResult.title}"?`
        : `Approve this database schema design for "${dbResult.title}"?`,
      suggestedOptions: isDiff
        ? [
            {
              id: 'db-approve',
              label: 'Approve schema changes & generate migration',
              description: 'Sign off on Before -> After diff',
              variantIndex: null
            },
            {
              id: 'db-revise',
              label: 'Revise schema (see table/column area notes)',
              description: 'Iterate before generating migrations',
              variantIndex: null
            }
          ]
        : [
            {
              id: 'db-approve',
              label: 'Approve new database schema',
              description: 'Proceed to create entities and migrations',
              variantIndex: null
            },
            {
              id: 'db-revise',
              label: 'Revise tables/relations (see notes)',
              description: 'Iterate on ERD before implementing',
              variantIndex: null
            }
          ]
    })
  }

  const copyCommand = (cmd: string): void => {
    void navigator.clipboard.writeText(cmd)
    toast.success('Copied CLI command')
  }

  return (
    <div className="space-y-6" data-testid="design-studio-settings-pane">
      {/* Header Banner */}
      <div className="rounded-xl border border-border bg-card/80 p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="inline-flex size-8 items-center justify-center rounded-lg bg-[#D9531E]/15 text-[#F97316]">
                <Palette className="size-4" />
              </span>
              <h2 className="text-base font-semibold text-foreground">
                Design & Database Studio
              </h2>
              <span className="rounded-full border border-[#D9531E]/40 bg-[#D9531E]/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#FDBA74]">
                Native Rust + MCP
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Built directly into Harpia Studio, CLI, and MCP: zero-emulator UI Show previews, 3-5
              variant UI Explore prototypes, pure-Rust anti-slop linting, UI Motion & Break-UI QA,
              plus interactive Database ERDs with Before/After schema diffing and Harpia Collab
              spatial review.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleSyncSkills()}
            disabled={syncingSkills}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#D9531E] px-3 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-95 disabled:opacity-60"
          >
            <Wand2 className="size-3.5" />
            {syncingSkills ? 'Syncing...' : 'Sync Native Pack to Agents'}
          </button>
        </div>

        {syncResult ? (
          <div className="mt-3 flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-200">
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
            <span className="min-w-0 break-all">
              Synced <strong>{syncResult.syncedSkills.join(', ')}</strong> to{' '}
              {syncResult.agentTargets.join(' & ')}
            </span>
          </div>
        ) : null}

        {/* Sub-navigation Tabs */}
        <div className="mt-4 flex flex-wrap gap-1.5 border-t border-border/70 pt-3">
          {(
            [
              { id: 'engines', label: 'Native Engines (7)', icon: Sparkles },
              { id: 'ui-lint', label: 'UI Slop Linter', icon: ShieldAlert },
              { id: 'db-diagrams', label: 'Database Diagrams & Diff', icon: Database }
            ] as const
          ).map((tab) => {
            const Icon = tab.icon
            const active = activeTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                  active
                    ? 'border-[#D9531E]/60 bg-[#D9531E]/15 text-foreground'
                    : 'border-border/70 bg-background/50 text-muted-foreground hover:text-foreground'
                )}
              >
                <Icon className="size-3.5" />
                {tab.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Tab 1: Native Engines */}
      {activeTab === 'engines' ? (
        <div className="space-y-2.5">
          {loadingPlaybooks ? (
            <div className="rounded-lg border border-border/70 bg-card/40 p-6 text-center text-xs text-muted-foreground">
              Loading native Harpia Studio engines...
            </div>
          ) : (
            playbooks.map((pb) => {
              const isOpen = expandedId === pb.id
              const detail = playbookDetail[pb.id]
              const isDb = pb.category === 'database'
              return (
                <div
                  key={pb.id}
                  className="overflow-hidden rounded-xl border border-border/80 bg-card/60"
                >
                  <button
                    type="button"
                    onClick={() => void handleTogglePlaybook(pb.id)}
                    className="flex w-full items-start justify-between gap-3 p-3.5 text-left transition-colors hover:bg-muted/25"
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span
                        className={cn(
                          'mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md',
                          isDb
                            ? 'bg-sky-500/15 text-sky-400'
                            : 'bg-[#D9531E]/15 text-[#F97316]'
                        )}
                      >
                        {isDb ? <Database className="size-3.5" /> : <Layers className="size-3.5" />}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-foreground">{pb.title}</span>
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {pb.slug}
                          </code>
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                          {pb.summary}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {pb.mcpTools.map((tool) => (
                            <span
                              key={tool}
                              className="rounded border border-border/70 bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85"
                            >
                              MCP: {tool}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>
                    {isOpen ? (
                      <ChevronDown className="mt-1 size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground" />
                    )}
                  </button>

                  {isOpen ? (
                    <div className="space-y-3 border-t border-border/70 bg-background/40 p-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-[#0F1115] px-2.5 py-1.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <Terminal className="size-3.5 shrink-0 text-[#F97316]" />
                          <code className="truncate font-mono text-[11px] text-zinc-200">
                            {pb.cliCommand}
                          </code>
                        </div>
                        <button
                          type="button"
                          onClick={() => copyCommand(pb.cliCommand)}
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          <Copy className="size-3" />
                          Copy
                        </button>
                      </div>

                      {detail ? (
                        <div className="grid gap-3 md:grid-cols-2">
                          <div className="rounded-lg border border-border/70 bg-card/50 p-3">
                            <p className="mb-1.5 text-[11px] font-semibold text-foreground">
                              Core Invariants
                            </p>
                            <ul className="space-y-1 text-[11px] text-muted-foreground">
                              {detail.rules.map((r) => (
                                <li key={r} className="flex items-start gap-1.5">
                                  <span className="mt-1 size-1.5 shrink-0 rounded-full bg-[#D9531E]" />
                                  <span>{r}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                          <div className="rounded-lg border border-border/70 bg-card/50 p-3">
                            <p className="mb-1.5 text-[11px] font-semibold text-foreground">
                              Completion Checklist
                            </p>
                            <ul className="space-y-1 text-[11px] text-muted-foreground">
                              {detail.checklist.map((item) => (
                                <li key={item} className="flex items-start gap-1.5">
                                  <CheckCircle2 className="mt-0.5 size-3 shrink-0 text-emerald-400" />
                                  <span>{item}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">Loading playbook...</p>
                      )}
                    </div>
                  ) : null}
                </div>
              )
            })
          )}
        </div>
      ) : null}

      {/* Tab 2: Pure-Rust UI Slop Linter */}
      {activeTab === 'ui-lint' ? (
        <div className="space-y-4 rounded-xl border border-border/80 bg-card/60 p-4">
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                Target Directory / File (optional)
              </label>
              <input
                type="text"
                value={lintPath}
                onChange={(e) => setLintPath(e.target.value)}
                placeholder="Active workspace root"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                Locked Radius Scale px (optional)
              </label>
              <input
                type="text"
                value={lintRadius}
                onChange={(e) => setLintRadius(e.target.value)}
                placeholder="e.g. 4, 8, 12"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
              />
            </div>
            <div className="flex items-end justify-between gap-2">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={lintGitOnly}
                  onChange={(e) => setLintGitOnly(e.target.checked)}
                  className="accent-[#D9531E]"
                />
                Uncommitted Git files only
              </label>
              <button
                type="button"
                onClick={() => void handleRunLint()}
                disabled={runningLint}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-95 disabled:opacity-60"
              >
                {runningLint ? (
                  <RefreshCw className="size-3.5 animate-spin" />
                ) : (
                  <Play className="size-3.5" />
                )}
                Run UI Lint
              </button>
            </div>
          </div>

          {lintError ? (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
              {lintError}
            </div>
          ) : null}

          {lintReport ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs">
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[10px] font-bold uppercase',
                    lintReport.passed
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'bg-rose-500/20 text-rose-300'
                  )}
                >
                  {lintReport.passed ? 'PASS' : 'FAIL'}
                </span>
                <span className="text-muted-foreground">
                  {lintReport.filesScanned} file(s) scanned
                </span>
                <span className="font-medium text-rose-300">{lintReport.errorCount} errors</span>
                <span className="font-medium text-amber-300">
                  {lintReport.warningCount} warnings
                </span>
              </div>

              {lintReport.findings.length === 0 ? (
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs text-emerald-200">
                  Zero UI slop or craft violations found.
                </div>
              ) : (
                <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
                  {lintReport.findings.map((f, idx) => (
                    <div
                      key={`${f.file}:${f.line}:${f.rule}:${idx}`}
                      className="rounded-lg border border-border/70 bg-background/70 px-3 py-2 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            'rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase',
                            f.severity === 'error'
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-amber-500/20 text-amber-300'
                          )}
                        >
                          {f.severity}
                        </span>
                        <code className="font-mono text-foreground">
                          {f.file}:{f.line}
                        </code>
                        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {f.rule}
                        </code>
                      </div>
                      <p className="mt-1 text-foreground/90">{f.message}</p>
                      <p className="mt-0.5 text-muted-foreground">{f.suggestion}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Tab 3: Database Diagrams & Before/After Diff */}
      {activeTab === 'db-diagrams' ? (
        <div className="space-y-4 rounded-xl border border-border/80 bg-card/60 p-4">
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                Diagram Title
              </label>
              <input
                type="text"
                value={dbTitle}
                onChange={(e) => setDbTitle(e.target.value)}
                placeholder="e.g. Billing Schema v2"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                Schema Folder / File (SQL, TypeORM, Prisma, Drizzle)
              </label>
              <input
                type="text"
                value={dbPath}
                onChange={(e) => setDbPath(e.target.value)}
                placeholder="Active workspace root (auto-detect)"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                Before Git Ref (optional for Before/After Diff)
              </label>
              <input
                type="text"
                value={dbBeforeRef}
                onChange={(e) => setDbBeforeRef(e.target.value)}
                placeholder="e.g. main or HEAD (empty = current ERD)"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-[#D9531E] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]/40"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-muted-foreground">
              Scans TypeORM <code className="font-mono">*.entity.ts</code>, Prisma{' '}
              <code className="font-mono">*.prisma</code>, SQL DDL, and Drizzle tables offline with
              zero live DB connection required.
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleGenerateDbDiagram()}
                disabled={buildingDb}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#D9531E] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-95 disabled:opacity-60"
              >
                {buildingDb ? (
                  <RefreshCw className="size-3.5 animate-spin" />
                ) : dbBeforeRef.trim() ? (
                  <GitCompare className="size-3.5" />
                ) : (
                  <Eye className="size-3.5" />
                )}
                {dbBeforeRef.trim() ? 'Generate Before/After Diff' : 'Generate Interactive ERD'}
              </button>
              {dbResult ? (
                <button
                  type="button"
                  onClick={handleShareDbToCollab}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#D9531E]/60 bg-[#D9531E]/15 px-3 py-1.5 text-xs font-semibold text-[#FDBA74] transition-colors hover:bg-[#D9531E]/25"
                >
                  <Send className="size-3.5" />
                  Share to Harpia Collab
                </button>
              ) : null}
            </div>
          </div>

          {dbError ? (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
              {dbError}
            </div>
          ) : null}

          {dbResult ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs">
                <span className="rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-sky-300">
                  {dbResult.mode === 'diff' ? 'Before / After Diff' : 'Database ERD'}
                </span>
                <span className="text-foreground font-medium">{dbResult.tableCount} tables</span>
                <span className="text-muted-foreground">{dbResult.relationCount} foreign keys</span>
                <span className="text-muted-foreground">
                  Format: {dbResult.schema.sourceFormat}
                </span>
                {dbResult.diff && dbResult.diff.risks.length > 0 ? (
                  <span className="inline-flex items-center gap-1 font-medium text-amber-300">
                    <AlertTriangle className="size-3.5" />
                    {dbResult.diff.risks.length} migration risk(s)
                  </span>
                ) : null}
              </div>

              <div className="h-[480px] overflow-hidden rounded-xl border border-border bg-[#0F1115]">
                {dbPreviewUrl ? (
                  <iframe
                    title={dbResult.title}
                    sandbox="allow-scripts allow-forms"
                    src={dbPreviewUrl}
                    className="h-full w-full border-0"
                  />
                ) : (
                  <iframe
                    title={dbResult.title}
                    sandbox="allow-scripts allow-forms"
                    srcDoc={dbResult.html}
                    className="h-full w-full border-0"
                  />
                )}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
