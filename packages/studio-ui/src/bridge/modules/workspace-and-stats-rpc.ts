import type {
  ArtifactKind,
  ArtifactRecord,
  HarpiaTransport,
  ProjectRecord,
  WorkspaceRecord,
  WorkspaceSpaceReport
} from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type {
  ClaudeUsageBreakdownRow,
  ClaudeUsageDailyPoint,
  ClaudeUsageRange,
  ClaudeUsageScanState,
  ClaudeUsageScope,
  ClaudeUsageSessionRow,
  ClaudeUsageSnapshot,
  ClaudeUsageSummary
} from '../../shared/agent-usage/analytics/claude-usage-types'
import type {
  CodexUsageBreakdownRow,
  CodexUsageDailyPoint,
  CodexUsageRange,
  CodexUsageScanState,
  CodexUsageScope,
  CodexUsageSessionRow,
  CodexUsageSnapshot,
  CodexUsageSummary
} from '../../shared/agent-usage/analytics/codex-usage-types'
import type {
  MuseUsageBreakdownRow,
  MuseUsageDailyPoint,
  MuseUsageRange,
  MuseUsageScanState,
  MuseUsageScope,
  MuseUsageSessionRow,
  MuseUsageSnapshot,
  MuseUsageSummary
} from '../../shared/agent-usage/analytics/muse-usage-types'
import type {
  OpenCodeUsageBreakdownRow,
  OpenCodeUsageDailyPoint,
  OpenCodeUsageRange,
  OpenCodeUsageScanState,
  OpenCodeUsageScope,
  OpenCodeUsageSessionRow,
  OpenCodeUsageSnapshot,
  OpenCodeUsageSummary
} from '../../shared/agent-usage/analytics/opencode-usage-types'
import type {
  ArtifactCloudOperation,
  ArtifactListItem,
  ArtifactListPage,
  ArtifactPublishedLink,
  ArtifactPublishResult
} from '../../shared/artifacts/artifacts'
import type { ExecutionHostId } from '../../shared/execution-host/execution-host'
import type { WorkspaceSpaceChange } from '../../shared/workspace-disk-space/workspace-space-change'
import type {
  WorkspaceSpaceAnalysis,
  WorkspaceSpaceAnalyzeResult,
  WorkspaceSpaceRepoSummary,
  WorkspaceSpaceScanProgress,
  WorkspaceSpaceWorktree
} from '../../shared/workspace-disk-space/workspace-space-types'
import type { PublishedWorkspaceLayout } from '../../shared/workspace-layout/published-layout/workspace-layout-published'
import type {
  WorkspaceLayoutSnapshotEntry,
  WorkspaceLayoutStreamFrame
} from '../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = ['workspaceSpace'] as const

const ARTIFACT_PUBLISHED_LINKS_SETTINGS_KEY = 'artifacts.publishedLinks'
const LAYOUT_SNAPSHOT_SETTINGS_KEY = 'layout.workspaces.snapshot'
const DEFAULT_ARTIFACT_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000
const ARTIFACT_PAGE_SIZE = 50
const RUNTIME_ID = 'harpia-local-runtime'

export type LayoutStreamListener = (frame: WorkspaceLayoutStreamFrame) => void

type PublishedLinkMeta = {
  artifactId: string
  slug: string
  shareUrl: string
  sourceKey: string
  fileName: string
  updatedAt: number
}

type RustProviderUsageBucket = {
  provider: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  estimatedCostUsd: number
  turns: number
}

type UsageProviderPrefix = 'claudeUsage' | 'codexUsage' | 'openCodeUsage' | 'museUsage'

const usageProviderEnabled: Record<UsageProviderPrefix, boolean> = {
  claudeUsage: true,
  codexUsage: true,
  openCodeUsage: true,
  museUsage: true
}

const usageProviderLastScan: Record<UsageProviderPrefix, number | null> = {
  claudeUsage: null,
  codexUsage: null,
  openCodeUsage: null,
  museUsage: null
}

let layoutEpoch = `harpia-layout-${Date.now()}`
let layoutSeq = 0
const layoutCache = new Map<string, PublishedWorkspaceLayout>()
let layoutHydrated = false

const publishedLinksCache = new Map<string, PublishedLinkMeta>()
let publishedLinksHydrated = false

function ok<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: `harpia-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: `harpia-err-${Date.now()}`,
    ok: false,
    error: { code, message },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function normalizePathKey(raw: string): string {
  const trimmed = raw.trim().replaceAll('\\', '/')
  if (!trimmed) return ''
  return (trimmed.replace(/\/+$/, '') || '/').toLowerCase()
}

function buildWorkspaceSpaceAnalysis(
  report: WorkspaceSpaceReport,
  projects: readonly ProjectRecord[],
  workspaces: readonly WorkspaceRecord[],
  scannedAt: number
): WorkspaceSpaceAnalysis {
  const projectsById = new Map<string, ProjectRecord>()
  for (const project of projects) {
    projectsById.set(project.id, project)
  }

  const workspacesById = new Map<string, WorkspaceRecord>()
  const workspacesByPath = new Map<string, WorkspaceRecord>()
  for (const ws of workspaces) {
    workspacesById.set(ws.id, ws)
    const key = normalizePathKey(ws.path)
    if (key && !workspacesByPath.has(key)) {
      workspacesByPath.set(key, ws)
    }
  }

  const worktrees: WorkspaceSpaceWorktree[] = []
  const worktreesByRepo = new Map<string, WorkspaceSpaceWorktree[]>()

  for (const item of Array.isArray(report?.items) ? report.items : []) {
    const ws = workspacesById.get(item.workspaceId) ?? workspacesByPath.get(normalizePathKey(item.path))
    const project = ws ? projectsById.get(ws.projectId) : undefined
    const repoId = project?.id ?? ws?.projectId ?? 'local'
    const repoPath = project?.rootPath ?? item.path
    const repoDisplayName = project?.name ?? (repoPath.split(/[\\/]/).filter(Boolean).pop() || repoId)
    const isMainWorktree = Boolean(
      project && normalizePathKey(project.rootPath) === normalizePathKey(item.path)
    )
    const worktreeId =
      ws && repoId && item.path ? `${repoId}::${item.path}` : item.workspaceId
    const sizeBytes = Number.isFinite(item.sizeBytes) ? Math.max(0, item.sizeBytes) : 0
    const reclaimableBytes = item.isArchived ? sizeBytes : 0

    const row: WorkspaceSpaceWorktree = {
      worktreeId,
      repoId,
      repoDisplayName,
      repoPath,
      displayName: item.name || ws?.displayName || ws?.name || item.path,
      path: item.path,
      branch: ws?.branch ?? '',
      isMainWorktree,
      isRemote: false,
      isSparse: false,
      canDelete: !isMainWorktree,
      lastActivityAt: ws?.updatedAtMs ?? scannedAt,
      status: 'ok',
      error: null,
      scannedAt,
      sizeBytes,
      reclaimableBytes,
      skippedEntryCount: 0,
      topLevelItems: [],
      omittedTopLevelItemCount: 0,
      omittedTopLevelSizeBytes: 0
    }

    worktrees.push(row)
    const bucket = worktreesByRepo.get(repoId) ?? []
    bucket.push(row)
    worktreesByRepo.set(repoId, bucket)
  }

  const repos: WorkspaceSpaceRepoSummary[] = []
  for (const [repoId, rows] of worktreesByRepo.entries()) {
    const project = projectsById.get(repoId)
    const first = rows[0]
    repos.push({
      repoId,
      displayName: project?.name ?? first?.repoDisplayName ?? repoId,
      path: project?.rootPath ?? first?.repoPath ?? '',
      isRemote: false,
      worktreeCount: rows.length,
      scannedWorktreeCount: rows.filter((r) => r.status === 'ok').length,
      unavailableWorktreeCount: rows.filter((r) => r.status !== 'ok').length,
      totalSizeBytes: rows.reduce((sum, r) => sum + r.sizeBytes, 0),
      reclaimableBytes: rows.reduce((sum, r) => sum + r.reclaimableBytes, 0),
      error: null
    })
  }
  repos.sort((left, right) => right.totalSizeBytes - left.totalSizeBytes || left.displayName.localeCompare(right.displayName))

  const totalSizeBytes =
    typeof report?.totalBytes === 'number' && Number.isFinite(report.totalBytes)
      ? report.totalBytes
      : worktrees.reduce((sum, r) => sum + r.sizeBytes, 0)
  const reclaimableBytes =
    typeof report?.reclaimableBytes === 'number' && Number.isFinite(report.reclaimableBytes)
      ? report.reclaimableBytes
      : worktrees.reduce((sum, r) => sum + r.reclaimableBytes, 0)

  return {
    scannedAt,
    totalSizeBytes,
    reclaimableBytes,
    worktreeCount: worktrees.length,
    scannedWorktreeCount: worktrees.filter((r) => r.status === 'ok').length,
    unavailableWorktreeCount: worktrees.filter((r) => r.status !== 'ok').length,
    repos,
    worktrees
  }
}

export function createDesktopWorkspaceSpaceApi(
  transport: HarpiaTransport
): PreloadApi['workspaceSpace'] {
  let cachedAnalysis: WorkspaceSpaceAnalysis | null = null
  let activeScanId: string | null = null
  let activeScanStartedAt = 0
  let cancelledScanId: string | null = null
  let spaceWindow: Window | null = null

  const progressListeners = new Set<(progress: WorkspaceSpaceScanProgress) => void>()
  const windowAnalysisListeners = new Set<(analysis: WorkspaceSpaceAnalysis) => void>()
  const windowStateListeners = new Set<(state: unknown) => void>()
  const windowStateRequestedListeners = new Set<() => void>()
  const windowClosedListeners = new Set<() => void>()
  const revealWorktreeListeners = new Set<
    (worktreeId: string, executionHostId?: ExecutionHostId, change?: WorkspaceSpaceChange) => void
  >()
  const worktreeRefreshListeners = new Set<() => void>()
  const issueRefreshListeners = new Set<
    (worktreeId: string, executionHostId?: ExecutionHostId) => void
  >()

  const emitProgress = (progress: WorkspaceSpaceScanProgress): void => {
    for (const listener of progressListeners) {
      try {
        listener(progress)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  const emitWindowAnalysis = (analysis: WorkspaceSpaceAnalysis): void => {
    for (const listener of windowAnalysisListeners) {
      try {
        listener(analysis)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  return {
    analyze: async (): Promise<WorkspaceSpaceAnalyzeResult> => {
      const scanId = `ws-space-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const startedAt = Date.now()
      activeScanId = scanId
      activeScanStartedAt = startedAt
      cancelledScanId = null

      emitProgress({
        scanId,
        state: 'running',
        startedAt,
        updatedAt: startedAt,
        totalRepoCount: 0,
        scannedRepoCount: 0,
        totalWorktreeCount: 0,
        scannedWorktreeCount: 0,
        currentRepoDisplayName: null,
        currentWorktreeDisplayName: null
      })

      try {
        const [report, projects, activeWorkspaces, deletedWorkspaces] = await Promise.all([
          transport.call<WorkspaceSpaceReport>('workspace.spaceAnalysis', {}),
          transport.call<ProjectRecord[]>('project.list', {}).catch(() => [] as ProjectRecord[]),
          transport
            .call<WorkspaceRecord[]>('workspace.list', {})
            .catch(() => [] as WorkspaceRecord[]),
          transport
            .call<WorkspaceRecord[]>('workspace.listDeleted', {})
            .catch(() => [] as WorkspaceRecord[])
        ])

        if (cancelledScanId === scanId) {
          return { ok: false, cancelled: true }
        }

        const scannedAt = Date.now()
        const allWorkspaces = [
          ...(Array.isArray(activeWorkspaces) ? activeWorkspaces : []),
          ...(Array.isArray(deletedWorkspaces) ? deletedWorkspaces : [])
        ]
        const analysis = buildWorkspaceSpaceAnalysis(
          report,
          Array.isArray(projects) ? projects : [],
          allWorkspaces,
          scannedAt
        )
        cachedAnalysis = analysis

        emitProgress({
          scanId,
          state: 'running',
          startedAt,
          updatedAt: scannedAt,
          totalRepoCount: analysis.repos.length,
          scannedRepoCount: analysis.repos.length,
          totalWorktreeCount: analysis.worktreeCount,
          scannedWorktreeCount: analysis.scannedWorktreeCount,
          currentRepoDisplayName: analysis.repos.at(-1)?.displayName ?? null,
          currentWorktreeDisplayName: analysis.worktrees.at(-1)?.displayName ?? null,
          completedMeasurements: analysis.worktrees.map((wt) => ({
            worktreeId: wt.worktreeId,
            ...(wt.executionHostId ? { executionHostId: wt.executionHostId } : {}),
            status: wt.status,
            sizeBytes: wt.sizeBytes
          }))
        })
        emitWindowAnalysis(analysis)

        return { ok: true, analysis }
      } finally {
        if (activeScanId === scanId) {
          activeScanId = null
        }
      }
    },

    cancel: async (): Promise<boolean> => {
      if (!activeScanId) {
        return false
      }
      cancelledScanId = activeScanId
      emitProgress({
        scanId: activeScanId,
        state: 'cancelling',
        startedAt: activeScanStartedAt || Date.now(),
        updatedAt: Date.now(),
        totalRepoCount: cachedAnalysis?.repos.length ?? 0,
        scannedRepoCount: 0,
        totalWorktreeCount: cachedAnalysis?.worktreeCount ?? 0,
        scannedWorktreeCount: 0,
        currentRepoDisplayName: null,
        currentWorktreeDisplayName: null
      })
      return true
    },

    getCachedAnalysis: async (): Promise<WorkspaceSpaceAnalysis | null> => cachedAnalysis,

    onProgress: (callback: (progress: WorkspaceSpaceScanProgress) => void) => {
      progressListeners.add(callback)
      return () => {
        progressListeners.delete(callback)
      }
    },

    openWindow: async (): Promise<void> => {
      if (spaceWindow && !spaceWindow.closed) {
        spaceWindow.focus()
        return
      }
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        const opened = window.open(
          `${window.location.origin}/space.html`,
          'harpia-workspace-space',
          'popup,width=1120,height=760'
        )
        if (opened) {
          spaceWindow = opened
          opened.addEventListener?.('beforeunload', () => {
            spaceWindow = null
            for (const listener of windowClosedListeners) {
              try {
                listener()
              } catch {
                // Isolate subscriber errors.
              }
            }
          })
        }
      }
      for (const listener of windowStateRequestedListeners) {
        try {
          listener()
        } catch {
          // Isolate subscriber errors.
        }
      }
      if (cachedAnalysis) {
        emitWindowAnalysis(cachedAnalysis)
      }
    },

    publishWindowAnalysis: async (analysis: WorkspaceSpaceAnalysis): Promise<void> => {
      cachedAnalysis = analysis
      emitWindowAnalysis(analysis)
    },

    publishWindowState: async (state: unknown): Promise<void> => {
      for (const listener of windowStateListeners) {
        try {
          listener(state)
        } catch {
          // Isolate subscriber errors.
        }
      }
    },

    requestWindowState: async (): Promise<void> => {
      for (const listener of windowStateRequestedListeners) {
        try {
          listener()
        } catch {
          // Isolate subscriber errors.
        }
      }
    },

    requestWorktreeRefresh: async (): Promise<void> => {
      for (const listener of worktreeRefreshListeners) {
        try {
          listener()
        } catch {
          // Isolate subscriber errors.
        }
      }
    },

    requestIssueRefresh: async (
      worktreeId: string,
      executionHostId?: ExecutionHostId
    ): Promise<void> => {
      for (const listener of issueRefreshListeners) {
        try {
          listener(worktreeId, executionHostId)
        } catch {
          // Isolate subscriber errors.
        }
      }
    },

    revealWorktree: async (
      worktreeId: string,
      executionHostId?: ExecutionHostId,
      change?: WorkspaceSpaceChange
    ): Promise<void> => {
      for (const listener of revealWorktreeListeners) {
        try {
          listener(worktreeId, executionHostId, change)
        } catch {
          // Isolate subscriber errors.
        }
      }
    },

    onWindowAnalysis: (callback: (analysis: WorkspaceSpaceAnalysis) => void) => {
      windowAnalysisListeners.add(callback)
      return () => {
        windowAnalysisListeners.delete(callback)
      }
    },

    onWindowStateRequested: (callback: () => void) => {
      windowStateRequestedListeners.add(callback)
      return () => {
        windowStateRequestedListeners.delete(callback)
      }
    },

    onWindowClosed: (callback: () => void) => {
      windowClosedListeners.add(callback)
      return () => {
        windowClosedListeners.delete(callback)
      }
    },

    onWindowState: (callback: (state: unknown) => void) => {
      windowStateListeners.add(callback)
      return () => {
        windowStateListeners.delete(callback)
      }
    },

    onRevealWorktree: (
      callback: (
        worktreeId: string,
        executionHostId?: ExecutionHostId,
        change?: WorkspaceSpaceChange
      ) => void
    ) => {
      revealWorktreeListeners.add(callback)
      return () => {
        revealWorktreeListeners.delete(callback)
      }
    },

    onWorktreeRefreshRequested: (callback: () => void) => {
      worktreeRefreshListeners.add(callback)
      return () => {
        worktreeRefreshListeners.delete(callback)
      }
    },

    onIssueRefreshRequested: (
      callback: (worktreeId: string, executionHostId?: ExecutionHostId) => void
    ) => {
      issueRefreshListeners.add(callback)
      return () => {
        issueRefreshListeners.delete(callback)
      }
    }
  }
}

async function readSettingsMap(transport: HarpiaTransport): Promise<Record<string, unknown>> {
  const raw = await transport
    .call<{ entries?: Record<string, unknown> } | Record<string, unknown>>('settings.get', {})
    .catch(() => ({}))
  if (raw && typeof raw === 'object' && 'entries' in raw && raw.entries && typeof raw.entries === 'object') {
    return raw.entries as Record<string, unknown>
  }
  return asRecord(raw)
}

async function ensurePublishedLinksHydrated(transport: HarpiaTransport): Promise<void> {
  if (publishedLinksHydrated) return
  publishedLinksHydrated = true
  const entries = await readSettingsMap(transport)
  const stored = asRecord(entries[ARTIFACT_PUBLISHED_LINKS_SETTINGS_KEY])
  for (const [key, val] of Object.entries(stored)) {
    const rec = asRecord(val)
    if (typeof rec.artifactId === 'string' && typeof rec.shareUrl === 'string') {
      publishedLinksCache.set(key, {
        artifactId: rec.artifactId,
        slug: typeof rec.slug === 'string' && rec.slug ? rec.slug : rec.artifactId,
        shareUrl: rec.shareUrl,
        sourceKey: typeof rec.sourceKey === 'string' && rec.sourceKey ? rec.sourceKey : key,
        fileName: typeof rec.fileName === 'string' ? rec.fileName : '',
        updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : Date.now()
      })
    }
  }
}

async function persistPublishedLinks(transport: HarpiaTransport): Promise<void> {
  const serialized: Record<string, PublishedLinkMeta> = {}
  for (const [key, value] of publishedLinksCache.entries()) {
    serialized[key] = value
  }
  await transport
    .call('settings.set', {
      key: ARTIFACT_PUBLISHED_LINKS_SETTINGS_KEY,
      value: serialized
    })
    .catch(() => {})
}

function buildArtifactShareUrl(slug: string): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'harpia://local'
  return `${origin}/artifacts/${encodeURIComponent(slug)}`
}

function normalizeArtifactKind(rawKind: unknown, contentType?: unknown): ArtifactKind {
  if (rawKind === 'html' || contentType === 'text/html') {
    return 'html'
  }
  return 'markdown'
}

function mapArtifactRecordToListItem(
  record: ArtifactRecord,
  linkMeta?: PublishedLinkMeta | null
): ArtifactListItem {
  const slug = record.publishedSlug || linkMeta?.slug || record.id
  const isHtml = record.kind === 'html'
  const sourceContentType = isHtml ? 'text/html' : 'text/markdown'
  const ext = isHtml ? 'html' : 'md'
  const createdMs = Number.isFinite(record.createdAtMs) ? record.createdAtMs : Date.now()
  const updatedMs = Number.isFinite(record.updatedAtMs) ? record.updatedAtMs : createdMs
  const expiresMs =
    typeof record.expiresAtMs === 'number' && Number.isFinite(record.expiresAtMs)
      ? record.expiresAtMs
      : createdMs + DEFAULT_ARTIFACT_EXPIRY_MS
  const byteSize = new TextEncoder().encode(record.content ?? '').byteLength
  const shareUrl = linkMeta?.shareUrl || buildArtifactShareUrl(slug)
  const fileName =
    linkMeta?.fileName ||
    (linkMeta?.sourceKey ? linkMeta.sourceKey.split(/[\\/]/).pop() ?? '' : '') ||
    `${slug}.${ext}`

  return {
    artifact: {
      version: 1,
      slug,
      title: record.title || null,
      originalFileName: fileName,
      sourceContentType,
      renderedContentType: 'text/html',
      createdAt: new Date(createdMs).toISOString(),
      updatedAt: new Date(updatedMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      byteSize,
      deletedAt: null
    },
    shareUrl
  }
}

async function resolveDefaultWorkspaceId(
  transport: HarpiaTransport,
  explicitId?: unknown
): Promise<string | null> {
  if (typeof explicitId === 'string' && explicitId.trim()) {
    return explicitId.trim()
  }
  const workspaces = await transport
    .call<WorkspaceRecord[]>('workspace.list', {})
    .catch(() => [] as WorkspaceRecord[])
  const active = Array.isArray(workspaces)
    ? workspaces.find((ws) => !ws.isArchived && !ws.isSleeping) ?? workspaces[0]
    : undefined
  return active?.id ?? null
}

function matchUsageBucketsForProvider(
  prefix: UsageProviderPrefix,
  buckets: readonly RustProviderUsageBucket[]
): RustProviderUsageBucket[] {
  return buckets.filter((bucket) => {
    const provider = String(bucket.provider ?? '').toLowerCase()
    if (prefix === 'claudeUsage') {
      return provider.includes('claude') || provider.includes('anthropic')
    }
    if (prefix === 'codexUsage') {
      return provider.includes('codex') || provider.includes('openai') || provider.includes('gpt')
    }
    if (prefix === 'openCodeUsage') {
      return provider.includes('opencode')
    }
    return provider.includes('muse')
  })
}

function normalizeScope(raw: unknown): 'orca' | 'all' {
  return raw === 'all' ? 'all' : 'orca'
}

function normalizeRange(raw: unknown): '7d' | '30d' | '90d' | 'all' {
  if (raw === '7d' || raw === '30d' || raw === '90d' || raw === 'all') {
    return raw
  }
  return '30d'
}

function todayIsoDay(): string {
  return new Date().toISOString().slice(0, 10)
}

function buildUsageProviderSnapshot(
  prefix: UsageProviderPrefix,
  buckets: readonly RustProviderUsageBucket[],
  scope: 'orca' | 'all',
  range: '7d' | '30d' | '90d' | 'all',
  limit: number
): ClaudeUsageSnapshot | CodexUsageSnapshot | OpenCodeUsageSnapshot | MuseUsageSnapshot {
  const matched = matchUsageBucketsForProvider(prefix, buckets)
  const inputTokens = matched.reduce((sum, b) => sum + Math.max(0, Number(b.inputTokens ?? 0)), 0)
  const outputTokens = matched.reduce((sum, b) => sum + Math.max(0, Number(b.outputTokens ?? 0)), 0)
  const cacheReadTokens = matched.reduce(
    (sum, b) => sum + Math.max(0, Number(b.cacheReadTokens ?? 0)),
    0
  )
  const turns = matched.reduce((sum, b) => sum + Math.max(0, Number(b.turns ?? 0)), 0)
  const totalCost = matched.reduce(
    (sum, b) => sum + Math.max(0, Number(b.estimatedCostUsd ?? 0)),
    0
  )
  const totalTokens = inputTokens + outputTokens + cacheReadTokens
  const hasData = turns > 0 || totalTokens > 0
  const sessions = hasData ? Math.max(1, matched.length) : 0
  const topBucket = [...matched].sort(
    (a, b) =>
      b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
      b.turns - a.turns
  )[0]
  const topModel = topBucket?.provider ?? null
  const topProject = hasData ? 'Harpia Workspace' : null
  const now = Date.now()
  usageProviderLastScan[prefix] = now
  const day = todayIsoDay()
  const lastActiveAt = new Date(now).toISOString()

  if (prefix === 'claudeUsage') {
    const scanState: ClaudeUsageScanState = {
      enabled: usageProviderEnabled[prefix],
      isScanning: false,
      lastScanStartedAt: now,
      lastScanCompletedAt: now,
      lastScanError: null,
      hasAnyClaudeData: hasData
    }
    const cacheDenom = inputTokens + cacheReadTokens
    const summary: ClaudeUsageSummary = {
      scope: scope as ClaudeUsageScope,
      range: range as ClaudeUsageRange,
      sessions,
      turns,
      zeroCacheReadTurns: cacheReadTokens === 0 ? turns : 0,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      cacheReuseRate: cacheDenom > 0 ? cacheReadTokens / cacheDenom : null,
      estimatedCostUsd: hasData ? totalCost : null,
      hasUnpricedModels: false,
      topModel,
      topProject,
      hasAnyClaudeData: hasData
    }
    const daily: ClaudeUsageDailyPoint[] = hasData
      ? [{ day, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 }]
      : []
    const modelBreakdown: ClaudeUsageBreakdownRow[] = matched.map((b) => ({
      key: b.provider,
      label: b.provider,
      sessions: b.turns > 0 ? 1 : 0,
      turns: b.turns,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      cacheReadTokens: b.cacheReadTokens,
      cacheWriteTokens: 0,
      estimatedCostUsd: b.estimatedCostUsd
    }))
    const projectBreakdown: ClaudeUsageBreakdownRow[] = hasData
      ? [
          {
            key: 'harpia-local',
            label: 'Harpia Workspace',
            sessions,
            turns,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens: 0,
            estimatedCostUsd: totalCost
          }
        ]
      : []
    const recentSessions: ClaudeUsageSessionRow[] = matched.slice(0, limit).map((b, idx) => ({
      sessionId: `harpia-${b.provider}-${idx + 1}`,
      lastActiveAt,
      durationMinutes: Math.max(1, b.turns),
      projectLabel: 'Harpia Workspace',
      branch: null,
      model: b.provider,
      turns: b.turns,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      cacheReadTokens: b.cacheReadTokens,
      cacheWriteTokens: 0
    }))
    return {
      scanState,
      summary,
      daily,
      modelBreakdown,
      projectBreakdown,
      recentSessions
    }
  }

  if (prefix === 'codexUsage') {
    const scanState: CodexUsageScanState = {
      enabled: usageProviderEnabled[prefix],
      isScanning: false,
      lastScanStartedAt: now,
      lastScanCompletedAt: now,
      lastScanError: null,
      hasAnyCodexData: hasData
    }
    const summary: CodexUsageSummary = {
      scope: scope as CodexUsageScope,
      range: range as CodexUsageRange,
      sessions,
      events: turns,
      inputTokens,
      cachedInputTokens: cacheReadTokens,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens,
      estimatedCostUsd: hasData ? totalCost : null,
      hasUnpricedModels: false,
      topModel,
      topProject,
      hasAnyCodexData: hasData
    }
    const daily: CodexUsageDailyPoint[] = hasData
      ? [
          {
            day,
            inputTokens,
            cachedInputTokens: cacheReadTokens,
            outputTokens,
            reasoningOutputTokens: 0,
            totalTokens
          }
        ]
      : []
    const modelBreakdown: CodexUsageBreakdownRow[] = matched.map((b) => ({
      key: b.provider,
      label: b.provider,
      sessions: b.turns > 0 ? 1 : 0,
      events: b.turns,
      inputTokens: b.inputTokens,
      cachedInputTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: b.inputTokens + b.outputTokens + b.cacheReadTokens,
      estimatedCostUsd: b.estimatedCostUsd,
      hasInferredPricing: false
    }))
    const projectBreakdown: CodexUsageBreakdownRow[] = hasData
      ? [
          {
            key: 'harpia-local',
            label: 'Harpia Workspace',
            sessions,
            events: turns,
            inputTokens,
            cachedInputTokens: cacheReadTokens,
            outputTokens,
            reasoningOutputTokens: 0,
            totalTokens,
            estimatedCostUsd: totalCost,
            hasInferredPricing: false
          }
        ]
      : []
    const recentSessions: CodexUsageSessionRow[] = matched.slice(0, limit).map((b, idx) => ({
      sessionId: `harpia-${b.provider}-${idx + 1}`,
      lastActiveAt,
      durationMinutes: Math.max(1, b.turns),
      projectLabel: 'Harpia Workspace',
      model: b.provider,
      events: b.turns,
      inputTokens: b.inputTokens,
      cachedInputTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: b.inputTokens + b.outputTokens + b.cacheReadTokens,
      hasInferredPricing: false
    }))
    return {
      scanState,
      summary,
      daily,
      modelBreakdown,
      projectBreakdown,
      recentSessions
    }
  }

  if (prefix === 'openCodeUsage') {
    const scanState: OpenCodeUsageScanState = {
      enabled: usageProviderEnabled[prefix],
      isScanning: false,
      lastScanStartedAt: now,
      lastScanCompletedAt: now,
      lastScanError: null,
      hasAnyOpenCodeData: hasData
    }
    const summary: OpenCodeUsageSummary = {
      scope: scope as OpenCodeUsageScope,
      range: range as OpenCodeUsageRange,
      sessions,
      events: turns,
      inputTokens,
      cachedInputTokens: cacheReadTokens,
      outputTokens,
      reasoningOutputTokens: 0,
      totalTokens,
      estimatedCostUsd: hasData ? totalCost : null,
      topModel,
      topProject,
      hasAnyOpenCodeData: hasData
    }
    const daily: OpenCodeUsageDailyPoint[] = hasData
      ? [
          {
            day,
            inputTokens,
            cachedInputTokens: cacheReadTokens,
            outputTokens,
            reasoningOutputTokens: 0,
            totalTokens
          }
        ]
      : []
    const modelBreakdown: OpenCodeUsageBreakdownRow[] = matched.map((b) => ({
      key: b.provider,
      label: b.provider,
      sessions: b.turns > 0 ? 1 : 0,
      events: b.turns,
      inputTokens: b.inputTokens,
      cachedInputTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: b.inputTokens + b.outputTokens + b.cacheReadTokens,
      estimatedCostUsd: b.estimatedCostUsd
    }))
    const projectBreakdown: OpenCodeUsageBreakdownRow[] = hasData
      ? [
          {
            key: 'harpia-local',
            label: 'Harpia Workspace',
            sessions,
            events: turns,
            inputTokens,
            cachedInputTokens: cacheReadTokens,
            outputTokens,
            reasoningOutputTokens: 0,
            totalTokens,
            estimatedCostUsd: totalCost
          }
        ]
      : []
    const recentSessions: OpenCodeUsageSessionRow[] = matched.slice(0, limit).map((b, idx) => ({
      sessionId: `harpia-${b.provider}-${idx + 1}`,
      lastActiveAt,
      durationMinutes: Math.max(1, b.turns),
      projectLabel: 'Harpia Workspace',
      model: b.provider,
      events: b.turns,
      inputTokens: b.inputTokens,
      cachedInputTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      reasoningOutputTokens: 0,
      totalTokens: b.inputTokens + b.outputTokens + b.cacheReadTokens
    }))
    return {
      scanState,
      summary,
      daily,
      modelBreakdown,
      projectBreakdown,
      recentSessions
    }
  }

  const scanState: MuseUsageScanState = {
    enabled: usageProviderEnabled[prefix],
    isScanning: false,
    lastScanStartedAt: now,
    lastScanCompletedAt: now,
    lastScanError: null,
    hasAnyMuseData: hasData
  }
  const summary: MuseUsageSummary = {
    scope: scope as MuseUsageScope,
    range: range as MuseUsageRange,
    sessions,
    events: turns,
    inputTokens,
    cachedInputTokens: cacheReadTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    totalTokens,
    topModel,
    topProject,
    hasAnyMuseData: hasData
  }
  const daily: MuseUsageDailyPoint[] = hasData
    ? [
        {
          day,
          inputTokens,
          cachedInputTokens: cacheReadTokens,
          outputTokens,
          reasoningOutputTokens: 0,
          totalTokens
        }
      ]
    : []
  const modelBreakdown: MuseUsageBreakdownRow[] = matched.map((b) => ({
    key: b.provider,
    label: b.provider,
    sessions: b.turns > 0 ? 1 : 0,
    events: b.turns,
    inputTokens: b.inputTokens,
    cachedInputTokens: b.cacheReadTokens,
    outputTokens: b.outputTokens,
    reasoningOutputTokens: 0,
    totalTokens: b.inputTokens + b.outputTokens + b.cacheReadTokens
  }))
  const projectBreakdown: MuseUsageBreakdownRow[] = hasData
    ? [
        {
          key: 'harpia-local',
          label: 'Harpia Workspace',
          sessions,
          events: turns,
          inputTokens,
          cachedInputTokens: cacheReadTokens,
          outputTokens,
          reasoningOutputTokens: 0,
          totalTokens
        }
      ]
    : []
  const recentSessions: MuseUsageSessionRow[] = matched.slice(0, limit).map((b, idx) => ({
    sessionId: `harpia-${b.provider}-${idx + 1}`,
    lastActiveAt,
    durationMinutes: Math.max(1, b.turns),
    projectLabel: 'Harpia Workspace',
    model: b.provider,
    events: b.turns,
    inputTokens: b.inputTokens,
    cachedInputTokens: b.cacheReadTokens,
    outputTokens: b.outputTokens,
    reasoningOutputTokens: 0,
    totalTokens: b.inputTokens + b.outputTokens + b.cacheReadTokens
  }))
  return {
    scanState,
    summary,
    daily,
    modelBreakdown,
    projectBreakdown,
    recentSessions
  }
}

function normalizePublishedLayout(
  key: string,
  raw: Record<string, unknown>,
  prev?: PublishedWorkspaceLayout
): PublishedWorkspaceLayout {
  const worktreeId =
    typeof raw.worktreeId === 'string' && raw.worktreeId.trim()
      ? raw.worktreeId.trim()
      : prev?.worktreeId ?? key
  return {
    ...(prev ?? {}),
    ...raw,
    worktreeId,
    groups: Array.isArray(raw.groups) ? raw.groups : (prev?.groups ?? []),
    tabs: Array.isArray(raw.tabs) ? raw.tabs : (prev?.tabs ?? []),
    editorFiles: Array.isArray(raw.editorFiles) ? raw.editorFiles : (prev?.editorFiles ?? []),
    browserTabs: Array.isArray(raw.browserTabs) ? raw.browserTabs : (prev?.browserTabs ?? [])
  } as PublishedWorkspaceLayout
}

async function ensureLayoutHydrated(transport: HarpiaTransport): Promise<void> {
  if (layoutHydrated) return
  layoutHydrated = true
  const entries = await readSettingsMap(transport)
  const stored = asRecord(entries[LAYOUT_SNAPSHOT_SETTINGS_KEY])
  for (const [key, val] of Object.entries(stored)) {
    const rec = asRecord(val)
    if (key.trim()) {
      layoutCache.set(key, normalizePublishedLayout(key, rec))
    }
  }
}

function buildLayoutSnapshotFrame(subscriptionId?: string): WorkspaceLayoutStreamFrame {
  const workspaces: WorkspaceLayoutSnapshotEntry[] = []
  for (const [key, layout] of layoutCache.entries()) {
    workspaces.push({ key, layout })
  }
  return {
    type: 'snapshot',
    ...(subscriptionId ? { subscriptionId } : {}),
    epoch: layoutEpoch,
    seq: layoutSeq,
    workspaces
  }
}

function broadcastLayoutFrame(
  layoutListeners: Set<LayoutStreamListener> | undefined,
  frame: WorkspaceLayoutStreamFrame
): void {
  if (!layoutListeners) return
  for (const listener of layoutListeners) {
    try {
      listener(frame)
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export async function subscribeLayoutStream(
  _params: unknown,
  transport: HarpiaTransport,
  layoutListeners: Set<LayoutStreamListener>,
  onFrame: LayoutStreamListener
): Promise<{ unsubscribe: () => void; subscriptionId: string }> {
  await ensureLayoutHydrated(transport)
  const subscriptionId = `layout-sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  layoutListeners.add(onFrame)
  onFrame(buildLayoutSnapshotFrame(subscriptionId))
  return {
    subscriptionId,
    unsubscribe: () => {
      layoutListeners.delete(onFrame)
    }
  }
}

export async function handleArtifactsAndStatsRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport,
  layoutListeners?: Set<LayoutStreamListener>
): Promise<RuntimeRpcResponse<unknown> | null> {
  const p = asRecord(params)

  switch (method) {
    case 'artifacts.list': {
      try {
        await ensurePublishedLinksHydrated(transport)
        const workspaceId = typeof p.workspaceId === 'string' && p.workspaceId.trim() ? p.workspaceId.trim() : null
        const sessionId = typeof p.sessionId === 'string' && p.sessionId.trim() ? p.sessionId.trim() : null
        const raw = await transport.call<ArtifactRecord[]>('artifact.list', {
          workspaceId,
          sessionId
        })
        const records = Array.isArray(raw) ? raw : []
        const linksByArtifactId = new Map<string, PublishedLinkMeta>()
        for (const meta of publishedLinksCache.values()) {
          linksByArtifactId.set(meta.artifactId, meta)
        }
        const allItems = records.map((rec) =>
          mapArtifactRecordToListItem(rec, linksByArtifactId.get(rec.id))
        )
        const offset =
          typeof p.cursor === 'string' && /^\d+$/.test(p.cursor) ? Number(p.cursor) : 0
        const pageItems = allItems.slice(offset, offset + ARTIFACT_PAGE_SIZE)
        const nextOffset = offset + pageItems.length
        const page: ArtifactListPage = {
          artifacts: pageItems,
          ...(nextOffset < allItems.length ? { nextCursor: String(nextOffset) } : {})
        }
        const response: ArtifactCloudOperation<ArtifactListPage> = {
          status: 'ok',
          value: page
        }
        return ok(response)
      } catch (e) {
        return err('artifacts_list_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'artifacts.create': {
      try {
        const workspaceId = await resolveDefaultWorkspaceId(transport, p.workspaceId)
        if (!workspaceId) {
          return err('workspace_not_found', 'No active workspace available to store artifact')
        }
        const content = typeof p.content === 'string' ? p.content : ''
        const title =
          typeof p.title === 'string' && p.title.trim()
            ? p.title.trim()
            : typeof p.fileName === 'string' && p.fileName.trim()
              ? p.fileName.trim()
              : 'Untitled artifact'
        const created = await transport.call<ArtifactRecord>('artifact.create', {
          workspaceId,
          sessionId: typeof p.sessionId === 'string' && p.sessionId.trim() ? p.sessionId.trim() : null,
          title,
          kind: normalizeArtifactKind(p.kind, p.contentType),
          content,
          expiresAtMs:
            typeof p.expiresAtMs === 'number' && Number.isFinite(p.expiresAtMs)
              ? p.expiresAtMs
              : null
        })
        return ok({
          status: 'ok',
          value: {
            artifact: created,
            item: mapArtifactRecordToListItem(created)
          }
        })
      } catch (e) {
        return err('artifacts_create_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'artifacts.update': {
      try {
        const id = typeof p.id === 'string' ? p.id.trim() : ''
        if (!id) {
          return err('invalid_params', 'Artifact id is required')
        }
        const updated = await transport.call<ArtifactRecord>('artifact.update', {
          id,
          title: typeof p.title === 'string' ? p.title : null,
          content: typeof p.content === 'string' ? p.content : '',
          expectedSha256: typeof p.expectedSha256 === 'string' ? p.expectedSha256 : null
        })
        return ok({
          status: 'ok',
          value: {
            artifact: updated,
            item: mapArtifactRecordToListItem(updated)
          }
        })
      } catch (e) {
        return err('artifacts_update_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'artifacts.delete': {
      try {
        await ensurePublishedLinksHydrated(transport)
        const target =
          typeof p.id === 'string' && p.id.trim()
            ? p.id.trim()
            : typeof p.slug === 'string' && p.slug.trim()
              ? p.slug.trim()
              : ''
        if (!target) {
          return err('invalid_params', 'Artifact id or slug is required')
        }

        let resolvedId = target
        for (const [sourceKey, meta] of publishedLinksCache.entries()) {
          if (meta.slug === target || meta.artifactId === target) {
            resolvedId = meta.artifactId
            publishedLinksCache.delete(sourceKey)
          }
        }
        if (resolvedId === target) {
          const all = await transport
            .call<ArtifactRecord[]>('artifact.list', { workspaceId: null, sessionId: null })
            .catch(() => [] as ArtifactRecord[])
          const match = (Array.isArray(all) ? all : []).find(
            (a) => a.id === target || a.publishedSlug === target
          )
          if (match) {
            resolvedId = match.id
          }
        }

        await transport.call<boolean>('artifact.delete', { id: resolvedId })
        await persistPublishedLinks(transport)
        const response: ArtifactCloudOperation<void> = { status: 'ok', value: undefined }
        return ok(response)
      } catch (e) {
        return err('artifacts_delete_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'artifacts.publish': {
      try {
        await ensurePublishedLinksHydrated(transport)
        const sourceKey = typeof p.sourceKey === 'string' ? p.sourceKey.trim() : ''
        const fileName = typeof p.fileName === 'string' ? p.fileName.trim() : 'artifact.md'
        const content = typeof p.content === 'string' ? p.content : ''
        const title =
          typeof p.title === 'string' && p.title.trim() ? p.title.trim() : fileName
        const kind = normalizeArtifactKind(p.kind, p.contentType)
        const existingLink = sourceKey ? publishedLinksCache.get(sourceKey) : undefined

        let saved: ArtifactRecord
        let change: 'created' | 'updated' = 'created'

        if (existingLink) {
          try {
            saved = await transport.call<ArtifactRecord>('artifact.update', {
              id: existingLink.artifactId,
              title,
              content,
              expectedSha256: null
            })
            change = 'updated'
          } catch {
            const workspaceId = await resolveDefaultWorkspaceId(transport, p.workspaceId)
            if (!workspaceId) {
              return err('workspace_not_found', 'No active workspace available to publish artifact')
            }
            saved = await transport.call<ArtifactRecord>('artifact.create', {
              workspaceId,
              sessionId: null,
              title,
              kind,
              content,
              expiresAtMs: null
            })
            change = 'created'
          }
        } else {
          const workspaceId = await resolveDefaultWorkspaceId(transport, p.workspaceId)
          if (!workspaceId) {
            return err('workspace_not_found', 'No active workspace available to publish artifact')
          }
          saved = await transport.call<ArtifactRecord>('artifact.create', {
            workspaceId,
            sessionId: null,
            title,
            kind,
            content,
            expiresAtMs: null
          })
          change = 'created'
        }

        const slug = saved.publishedSlug || existingLink?.slug || saved.id
        const shareUrl = buildArtifactShareUrl(slug)
        const meta: PublishedLinkMeta = {
          artifactId: saved.id,
          slug,
          shareUrl,
          sourceKey: sourceKey || saved.id,
          fileName,
          updatedAt: Date.now()
        }
        publishedLinksCache.set(meta.sourceKey, meta)
        await persistPublishedLinks(transport)

        const item = mapArtifactRecordToListItem(saved, meta)
        const response: ArtifactCloudOperation<ArtifactPublishResult> = {
          status: 'ok',
          value: { change, item }
        }
        return ok(response)
      } catch (e) {
        return err('artifacts_publish_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'artifacts.getPublishedLink': {
      try {
        await ensurePublishedLinksHydrated(transport)
        const sourceKey = typeof p.sourceKey === 'string' ? p.sourceKey.trim() : ''
        const meta = sourceKey ? publishedLinksCache.get(sourceKey) : undefined
        const response: ArtifactCloudOperation<ArtifactPublishedLink | null> = {
          status: 'ok',
          value: meta ? { shareUrl: meta.shareUrl } : null
        }
        return ok(response)
      } catch (e) {
        return err('artifacts_link_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'usage.call': {
      try {
        const innerMethod = typeof p.method === 'string' ? p.method.trim() : ''
        const innerParams = asRecord(p.params)
        const sep = innerMethod.indexOf(':')
        const rawPrefix = sep > 0 ? innerMethod.slice(0, sep) : 'claudeUsage'
        const action = sep > 0 ? innerMethod.slice(sep + 1) : innerMethod
        const prefix: UsageProviderPrefix =
          rawPrefix === 'codexUsage' ||
          rawPrefix === 'openCodeUsage' ||
          rawPrefix === 'museUsage'
            ? rawPrefix
            : 'claudeUsage'

        if (action === 'setEnabled') {
          usageProviderEnabled[prefix] = innerParams.enabled !== false
        }

        const rawBuckets = await transport
          .call<RustProviderUsageBucket[]>('usage.summary', {})
          .catch(() => [] as RustProviderUsageBucket[])
        const buckets = Array.isArray(rawBuckets) ? rawBuckets : []
        const scope = normalizeScope(innerParams.scope)
        const range = normalizeRange(innerParams.range)
        const limit =
          typeof innerParams.limit === 'number' && innerParams.limit > 0
            ? Math.min(200, Math.floor(innerParams.limit))
            : 25
        const snapshot = buildUsageProviderSnapshot(prefix, buckets, scope, range, limit)

        switch (action) {
          case 'getScanState':
          case 'setEnabled':
          case 'refresh':
            return ok(snapshot.scanState)
          case 'getSummary':
            return ok(snapshot.summary)
          case 'getDaily':
            return ok(snapshot.daily)
          case 'getBreakdown':
            return ok(
              innerParams.kind === 'project'
                ? snapshot.projectBreakdown
                : snapshot.modelBreakdown
            )
          case 'getRecentSessions':
            return ok(snapshot.recentSessions)
          case 'getSnapshot':
          default:
            return ok(snapshot)
        }
      } catch (e) {
        return err('usage_call_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'layout.subscribe': {
      try {
        await ensureLayoutHydrated(transport)
        const subscriptionId = `layout-sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const snapshot = buildLayoutSnapshotFrame(subscriptionId)
        broadcastLayoutFrame(layoutListeners, snapshot)
        return ok(snapshot)
      } catch (e) {
        return err('layout_subscribe_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'layout.unsubscribe': {
      return ok({ ok: true, unsubscribed: true })
    }

    case 'layout.apply': {
      try {
        await ensureLayoutHydrated(transport)
        const wtKey =
          typeof p.key === 'string' && p.key.trim()
            ? p.key.trim()
            : typeof p.worktree === 'string' && p.worktree.trim()
              ? p.worktree.trim()
              : typeof p.worktreeId === 'string' && p.worktreeId.trim()
                ? p.worktreeId.trim()
                : '__global__'
        const rawPatch =
          p.layout && typeof p.layout === 'object' && !Array.isArray(p.layout)
            ? asRecord(p.layout)
            : p.patch && typeof p.patch === 'object' && !Array.isArray(p.patch)
              ? asRecord(p.patch)
              : p

        layoutSeq += 1
        if (p.remove === true || p.type === 'removed') {
          layoutCache.delete(wtKey)
          broadcastLayoutFrame(layoutListeners, {
            type: 'removed',
            key: wtKey,
            seq: layoutSeq
          })
        } else {
          const nextLayout = normalizePublishedLayout(wtKey, rawPatch, layoutCache.get(wtKey))
          layoutCache.set(wtKey, nextLayout)
          broadcastLayoutFrame(layoutListeners, {
            type: 'workspace',
            key: wtKey,
            layout: nextLayout,
            seq: layoutSeq
          })
        }

        const serialized: Record<string, PublishedWorkspaceLayout> = {}
        for (const [k, v] of layoutCache.entries()) {
          serialized[k] = v
        }
        await transport
          .call('settings.set', {
            key: LAYOUT_SNAPSHOT_SETTINGS_KEY,
            value: serialized
          })
          .catch(() => {})

        return ok({
          applied: true,
          ok: true,
          seq: layoutSeq,
          revision: layoutSeq,
          epoch: layoutEpoch
        })
      } catch (e) {
        return err('layout_apply_failed', e instanceof Error ? e.message : String(e))
      }
    }

    default:
      return null
  }
}
