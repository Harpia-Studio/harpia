import { BinaryOpcode, type HarpiaTransport } from '@harpia/protocol'
import {
  RUNTIME_CAPABILITIES,
  RUNTIME_PROTOCOL_VERSION
} from '../shared/remote-runtime/protocol/protocol-version'
import { HarpiaAgentSessionManager } from './harpia-agent-sessions'
import { recordRpcCall } from './harpia-telemetry'
import {
  GLOBAL_RULES_TARGETS,
  type GlobalRulesTargetStatus
} from '../shared/global-rules/global-rules-types'
import {
  buildAutomationListResponse,
  decodeBase64ToUtf8Safe,
  handleExtendedRuntimeRpc,
  joinWorkspacePath,
  mapAutomationRunToUi,
  mapDeletedWorkspaceRecord,
  mapMemoryRecordToDetail,
  mapMemoryRecordToSummary,
  mapMemorySearchHitToUi,
  mapProjectToRepoRecord,
  mapRustLinearStatus,
  mapRustWakaTimeHealthCheck,
  mapRustWakaTimeStatus,
  mapWorkspaceToWorktreeRecord,
  normalizeRawAccounts,
  stripMemorySlug,
  writeFileWithDiskPrecondition,
  type RuntimeRpcResponse
} from './harpia-runtime-rpc-extended'
import {
  subscribeLayoutStream,
  type LayoutStreamListener
} from './modules/workspace-and-stats-rpc'
import { subscribeBrowserScreencast } from './modules/browser-rpc'
import { subscribeOrchestrationStream } from './modules/orchestration-vault-rpc'
import { handleAccountsExtendedRpc } from './modules/accounts-rpc'
export { joinWorkspacePath }
import type { FileWriteDiskPrecondition } from '../shared/file-write/file-write-disk-precondition'
import {
  TerminalStreamOpcode,
  decodeTerminalStreamFrame,
  decodeTerminalStreamJson,
  decodeTerminalStreamText,
  encodeTerminalStreamFrame,
  encodeTerminalStreamJson,
  encodeTerminalStreamText
} from '../shared/terminal/stream/terminal-stream-protocol'
import {
  buildAccountsSnapshotFromRaw,
  buildEmptyAntigravityChatSignInStatus,
  buildEmptyWakaTimeStatus
} from './harpia-rpc-contracts'
import type { LocalWindowsRuntimePreference } from '../shared/execution-host/project-runtime-preference'
import type { GroupHookCheckResult } from '../shared/project/groups/project-group-hooks'
import type {
  NestedRepoScanOptions,
  NestedRepoScanResult,
  ProjectGroup,
  ProjectGroupImportMode,
  ProjectGroupImportProjectResult,
  ProjectGroupImportResult,
  ProjectGroupMutation,
  ProjectGroupUpdate
} from '../shared/project/groups/project-group-types'
import type {
  Project,
  ProjectConfig,
  ProjectCreateArgs,
  ProjectHostSetup,
  ProjectMember,
  ProjectUpdateArgs
} from '../shared/project/project-types'
import type { MultiRepoWorkspaceStatusSnapshot } from '../shared/project/source-control/multi-repo-source-control-types'
import type { TaskFolderMemberCheckout } from '../shared/project/task-folder/task-folder-types'
import type { RepoWorkspaceMember } from '../shared/project/groups/project-group-repo-workspaces'
import type { FolderWorkspace } from '../shared/folder-workspaces/folder-workspace-types'
import type {
  FolderWorkspacePathStatus,
  FolderWorkspacePathStatusRequest
} from '../shared/folder-workspaces/folder-workspace-path-status'
import type { SparsePreset } from '../shared/worktree/create-types'
import type { WorkspaceLineage, WorktreeLineage } from '../shared/worktree/lineage-types'
import type { RepoIcon } from '../shared/repository/appearance/repo-icon'
import type { Repo } from '../shared/repository/repo-types'

export const MULTI_REPO_CATALOG_SETTINGS_KEY = 'studio.multiRepoCatalog'

export interface PersistedProjectMetadata {
  id: string
  displayName?: string
  badgeColor?: string
  repoIcon?: RepoIcon | null
  shortCode?: string
  isStandalone?: boolean
  members?: ProjectMember[]
  config?: ProjectConfig
  sourceRepoIds?: string[]
  kind?: 'git' | 'folder'
  localWindowsRuntimePreference?: LocalWindowsRuntimePreference
  createdAt?: number
  updatedAt?: number
  configUpdatedAt?: number
}

export interface PersistedRepoOverride {
  hiddenAt?: number | null
  groupId?: string | null
  projectGroupOrder?: number | null
  kind?: 'git' | 'folder'
  badgeColor?: string
  repoIcon?: RepoIcon | null
}

export interface PersistedMultiRepoCatalog {
  projectsById: Record<string, PersistedProjectMetadata>
  repoOverridesById: Record<string, PersistedRepoOverride>
  projectGroups: ProjectGroup[]
  folderWorkspaces: FolderWorkspace[]
  repoOrder: string[]
  sparsePresetsByRepo: Record<string, SparsePreset[]>
  worktreeLineage: Record<string, WorktreeLineage>
  workspaceLineage: Record<string, WorkspaceLineage>
}

function createEmptyMultiRepoCatalog(): PersistedMultiRepoCatalog {
  return {
    projectsById: {},
    repoOverridesById: {},
    projectGroups: [],
    folderWorkspaces: [],
    repoOrder: [],
    sparsePresetsByRepo: {},
    worktreeLineage: {},
    workspaceLineage: {}
  }
}

function parseMultiRepoCatalog(raw: unknown): PersistedMultiRepoCatalog {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyMultiRepoCatalog()
  }
  const rec = raw as Record<string, unknown>
  const projectsById: Record<string, PersistedProjectMetadata> = {}
  if (rec.projectsById && typeof rec.projectsById === 'object' && !Array.isArray(rec.projectsById)) {
    for (const [id, entry] of Object.entries(rec.projectsById as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        projectsById[id] = { ...(entry as PersistedProjectMetadata), id }
      }
    }
  }
  const repoOverridesById: Record<string, PersistedRepoOverride> = {}
  if (
    rec.repoOverridesById &&
    typeof rec.repoOverridesById === 'object' &&
    !Array.isArray(rec.repoOverridesById)
  ) {
    for (const [id, entry] of Object.entries(rec.repoOverridesById as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        repoOverridesById[id] = { ...(entry as PersistedRepoOverride) }
      }
    }
  }
  const projectGroups: ProjectGroup[] = Array.isArray(rec.projectGroups)
    ? rec.projectGroups
        .filter((g): g is ProjectGroup => Boolean(g && typeof g === 'object' && !Array.isArray(g)))
        .map((g) => ({ ...g }))
    : []
  const folderWorkspaces: FolderWorkspace[] = Array.isArray(rec.folderWorkspaces)
    ? rec.folderWorkspaces
        .filter((fw): fw is FolderWorkspace => Boolean(fw && typeof fw === 'object' && !Array.isArray(fw)))
        .map((fw) => ({ ...fw }))
    : []
  const repoOrder: string[] = Array.isArray(rec.repoOrder)
    ? rec.repoOrder.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : []
  const sparsePresetsByRepo: Record<string, SparsePreset[]> = {}
  if (
    rec.sparsePresetsByRepo &&
    typeof rec.sparsePresetsByRepo === 'object' &&
    !Array.isArray(rec.sparsePresetsByRepo)
  ) {
    for (const [repoId, list] of Object.entries(rec.sparsePresetsByRepo as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        sparsePresetsByRepo[repoId] = list
          .filter((item): item is SparsePreset => Boolean(item && typeof item === 'object'))
          .map((item) => ({ ...item }))
      }
    }
  }
  const worktreeLineage: Record<string, WorktreeLineage> = {}
  if (
    rec.worktreeLineage &&
    typeof rec.worktreeLineage === 'object' &&
    !Array.isArray(rec.worktreeLineage)
  ) {
    for (const [id, entry] of Object.entries(rec.worktreeLineage as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        worktreeLineage[id] = { ...(entry as WorktreeLineage) }
      }
    }
  }
  const workspaceLineage: Record<string, WorkspaceLineage> = {}
  if (
    rec.workspaceLineage &&
    typeof rec.workspaceLineage === 'object' &&
    !Array.isArray(rec.workspaceLineage)
  ) {
    for (const [id, entry] of Object.entries(rec.workspaceLineage as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        workspaceLineage[id] = { ...(entry as WorkspaceLineage) }
      }
    }
  }
  return {
    projectsById,
    repoOverridesById,
    projectGroups,
    folderWorkspaces,
    repoOrder,
    sparsePresetsByRepo,
    worktreeLineage,
    workspaceLineage
  }
}

function basenameFromPath(raw: string): string {
  const normalized = normalizeWorkspacePath(raw)
  const parts = normalized.split('/').filter(Boolean)
  return parts.at(-1) ?? (normalized || 'Project')
}

export interface RuntimeHostStatusSnapshot {
  environmentId: string
  pairingRevision: number
  sequence: number
  checkedAt: number
  status: Record<string, unknown> | null
  verification: 'checking' | 'verified' | 'unavailable' | 'blocked'
  blockedReason?: 'access-revoked' | 'server-replaced' | 'incompatible'
  transport: 'unknown' | 'connecting' | 'ready' | 'disconnected'
  remoteControl?: Record<string, unknown> | null
  retired?: true
  sharedHost?: true
}

export type RuntimeHostStatusResponse = RuntimeRpcResponse<Record<string, unknown>>

export interface HarpiaRuntimeClientOptions {
  transport: HarpiaTransport
  environmentId: string
  pairingRevision?: number
  publishStatus?: (snapshot: RuntimeHostStatusSnapshot) => void
}

interface SubscriptionCallbacks {
  onResponse: (response: RuntimeRpcResponse<unknown>) => void
  onBinary?: (bytes: Uint8Array) => void
  onError?: (error: { code: string; message: string }) => void
  onClose?: () => void
}

interface RawWorkspace {
  id: string
  projectId: string
  name: string
  displayName?: string | null
  displayNamePinned?: boolean
  branch?: string | null
  path: string
  emoji?: string | null
  isDefault?: boolean
  isPinned?: boolean
  isSlept?: boolean
  isSleeping?: boolean
  isArchived?: boolean
  sortOrder?: number
  createdAt?: number
  createdAtMs?: number
  updatedAt?: number
  updatedAtMs?: number
}

interface RawProject {
  id: string
  name: string
  displayName?: string
  path?: string
  rootPath?: string
  kind?: string
  defaultBranch?: string | null
  hidden?: boolean
  icon?: string | null
  groupName?: string | null
  createdAt?: number
  createdAtMs?: number
  updatedAt?: number
  updatedAtMs?: number
}

const HARPIA_RUNTIME_CAPABILITIES = RUNTIME_CAPABILITIES.filter(
  (cap) => cap !== 'agent-session.structured.availability.v1'
)

function ok<T>(result: T, runtimeId = 'harpia-local-runtime'): RuntimeRpcResponse<T> {
  return {
    id: `harpia-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId }
  } as RuntimeRpcResponse<T>
}

function err(code: string, message: string, runtimeId = 'harpia-local-runtime'): RuntimeRpcResponse<never> {
  return {
    id: `harpia-err-${Date.now()}`,
    ok: false,
    error: { code, message },
    _meta: { runtimeId }
  } as RuntimeRpcResponse<never>
}

function normalizeWorkspacePath(raw: string): string {
  let normalized = raw.trim().replaceAll('\\', '/')
  while (normalized.length > 1 && normalized.endsWith('/') && !normalized.endsWith(':/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function isLikelyFilesystemPath(raw: string): boolean {
  return (
    raw.startsWith('/') ||
    raw.startsWith('~') ||
    /^[A-Za-z]:[\\/]/.test(raw) ||
    raw.startsWith('\\\\')
  )
}

function mapProjectToRepo(project: RawProject): Record<string, unknown> {
  return mapProjectToRepoRecord(project as unknown as Record<string, unknown>)
}

function mapWorkspaceToWorktree(ws: RawWorkspace): Record<string, unknown> {
  return mapWorkspaceToWorktreeRecord(ws as unknown as Record<string, unknown>)
}

function normalizeHostPlatform(rawOs: unknown): 'darwin' | 'win32' | 'linux' {
  const s = String(rawOs ?? 'linux').toLowerCase()
  if (s === 'macos' || s === 'darwin') return 'darwin'
  if (s === 'windows' || s === 'win32') return 'win32'
  return 'linux'
}

function isUnknownMethodError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '').toLowerCase()
    if (code === 'method_not_found' || code === 'unknown_method') return true
  }
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return (
    msg.includes('unknown rust rpc method') ||
    msg.includes('unknown rpc method') ||
    msg.includes('method not found') ||
    msg.includes('method_not_found') ||
    msg.includes('unknown method')
  )
}

function extractRpcErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.trim()) return code.trim()
  }
  return 'harpia_rpc_error'
}

export class HarpiaRuntimeClient {
  readonly transport: HarpiaTransport
  readonly environmentId: string
  readonly pairingRevision: number
  readonly agentSessions: HarpiaAgentSessionManager
  connectionEpoch = 1
  private statusSequence = 1
  private readonly publishStatus?: (snapshot: RuntimeHostStatusSnapshot) => void
  private cachedStatus: RuntimeHostStatusSnapshot | null = null
  private workspaceByPath = new Map<string, RawWorkspace>()
  private workspaceById = new Map<string, RawWorkspace>()
  private terminalUuidById = new Map<string, string>()
  private terminalChannelById = new Map<string, number>()
  private openTabs = new Map<string, Record<string, unknown>>()
  private closedTabsStack: Array<Record<string, unknown>> = []
  private activeTabIdByWorktree = new Map<string, string>()
  private sessionTabsHydrated = false
  private tabSnapshotVersion = 1
  private readonly sessionTabListeners = new Set<(event: Record<string, unknown>) => void>()
  private readonly sessionTabWorktreeListeners = new Map<
    string,
    Set<(event: Record<string, unknown>) => void>
  >()
  private readonly wakatimeStatusListeners = new Set<(snapshot: Record<string, unknown>) => void>()
  private readonly layoutListeners = new Set<LayoutStreamListener>()
  private refreshWorkspaceIndexPromise: Promise<{
    projects: RawProject[]
    workspaces: RawWorkspace[]
  }> | null = null
  private workspaceIndexCache: {
    expiresAt: number
    data: { projects: RawProject[]; workspaces: RawWorkspace[] }
  } | null = null
  private readonly rpcCache = new Map<string, { expiresAt: number; value: unknown }>()
  private readonly rpcInFlight = new Map<string, Promise<unknown>>()
  private readonly rpcCacheGen = new Map<string, number>()
  private workspaceIndexGen = 0
  private cachedUiState: Record<string, unknown> | null = null
  private uiStateRevision: number | null = null
  private lastSavedUiStateRevision: number | null = null
  private lastSavedUiStateJson: string | null = null
  private uiStateSaveInFlight = false
  private uiStateSavePromise: Promise<void> | null = null
  private uiStateSavePending = false
  private uiStateHydratedFromHost = false
  private uiStatePersistScheduled = false
  private cachedInstalledBundledSkills: string[] | null = null
  private aiMemoryConfigState: {
    activeProviderId: string
    providers: Record<string, Record<string, unknown>>
    projectLinks: Record<string, unknown>
  } = {
    activeProviderId: 'harpia-local',
    providers: {
      'harpia-local': {
        serverUrl: '',
        dataDir: '',
        binaryPath: '',
        defaultWorkspace: 'default'
      }
    },
    projectLinks: {}
  }
  private readonly pushUnsubscribers: Array<() => void> = []
  private readonly settingsChangeListeners = new Set<(payload: Record<string, unknown>) => void>()
  private readonly uiStateChangeListeners = new Set<(payload: Record<string, unknown>) => void>()
  private readonly fsChangeListeners = new Set<(payload: Record<string, unknown>) => void>()
  private readonly clientEventListeners = new Set<(topic: string, payload: Record<string, unknown>) => void>()
  private readonly nestedScanProgressListeners = new Set<
    (data: { scanId: string; scan: NestedRepoScanResult }) => void
  >()
  private readonly cancelledNestedScanIds = new Set<string>()
  private multiRepoCatalog: PersistedMultiRepoCatalog = createEmptyMultiRepoCatalog()
  private multiRepoCatalogHydrated = false
  private multiRepoCatalogHydratePromise: Promise<PersistedMultiRepoCatalog> | null = null
  private multiRepoCatalogSaveInFlight = false

  readonly statusOwner = {
    read: (): RuntimeHostStatusSnapshot | null => this.cachedStatus,
    refresh: async (): Promise<RuntimeHostStatusResponse> => {
      const resp = await this.call('status.get')
      return resp as RuntimeHostStatusResponse
    }
  }

  constructor(options: HarpiaRuntimeClientOptions) {
    this.transport = options.transport
    this.environmentId = options.environmentId
    this.pairingRevision = options.pairingRevision ?? Date.now()
    this.publishStatus = options.publishStatus
    this.agentSessions = new HarpiaAgentSessionManager(options.transport)
    const initialStatus = {
      ready: true,
      runtimeId: 'harpia-local-runtime',
      rendererGraphEpoch: 1,
      graphStatus: 'ready' as const,
      authoritativeWindowId: 1,
      desktopWindowStatus: 'available' as const,
      liveTabCount: 0,
      liveLeafCount: 0,
      runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverProtocolVersion: RUNTIME_PROTOCOL_VERSION,
      capabilities: [...HARPIA_RUNTIME_CAPABILITIES],
      appVersion: '0.1.0',
      hostPlatform: 'linux' as const,
      machineName: 'Harpia Local',
      app: { running: true, version: '0.1.0', platform: 'linux', arch: 'x86_64' },
      runtime: {
        id: 'harpia-local-runtime',
        version: '0.1.0',
        platform: 'linux',
        protocolVersion: RUNTIME_PROTOCOL_VERSION
      },
      graph: { ready: true }
    }
    this.cachedStatus = {
      environmentId: this.environmentId,
      pairingRevision: this.pairingRevision,
      sequence: this.statusSequence,
      checkedAt: Date.now(),
      status: initialStatus as unknown as RuntimeHostStatusSnapshot['status'],
      verification: 'verified',
      transport: 'ready'
    }
    this.installPushTopicSubscriptions()
  }

  private installPushTopicSubscriptions(): void {
    const sub = this.transport.subscribe?.bind(this.transport)
    if (!sub) return

    const topics = [
      'settings.changed',
      'ui.state.changed',
      'fs.changed',
      'ratelimit.updated',
      'orchestration.progress',
      'control.audit.entry',
      'account.changed',
      'resync.required'
    ] as const

    for (const topic of topics) {
      const unsub = sub(topic, (ev) => {
        const rec = (ev && typeof ev === 'object' ? ev : {}) as Record<string, unknown>
        const payload = (
          rec.payload && typeof rec.payload === 'object' ? rec.payload : rec
        ) as Record<string, unknown>

        if (topic === 'settings.changed') {
          this.invalidateCache('settings.get')
          this.agentSessions.invalidateCatalogCache()
          if (
            !this.multiRepoCatalogSaveInFlight &&
            (!payload.key || payload.key === MULTI_REPO_CATALOG_SETTINGS_KEY)
          ) {
            this.multiRepoCatalogHydrated = false
            this.multiRepoCatalogHydratePromise = null
          }
          for (const fn of this.settingsChangeListeners) {
            try {
              fn(payload)
            } catch {
              // Listener errors must not break push dispatch.
            }
          }
        } else if (topic === 'ui.state.changed') {
          const incomingRev = typeof payload.revision === 'number' ? payload.revision : null
          const isSelfEcho =
            this.uiStateSaveInFlight ||
            this.uiStateSavePromise !== null ||
            (incomingRev !== null &&
              this.lastSavedUiStateRevision !== null &&
              incomingRev <= this.lastSavedUiStateRevision)
          if (incomingRev !== null) {
            this.uiStateRevision = incomingRev
          }
          if (isSelfEcho) {
            return
          }
          this.uiStateHydratedFromHost = false
          for (const fn of this.uiStateChangeListeners) {
            try {
              fn(payload)
            } catch {
              // Ignore listener errors.
            }
          }
        } else if (topic === 'fs.changed') {
          for (const fn of this.fsChangeListeners) {
            try {
              fn(payload)
            } catch {
              // Ignore listener errors.
            }
          }
        } else if (topic === 'ratelimit.updated' || topic === 'account.changed') {
          this.invalidateCache('accounts.list')
        } else if (topic === 'resync.required') {
          this.workspaceIndexGen += 1
          this.workspaceIndexCache = null
          this.refreshWorkspaceIndexPromise = null
          this.rpcCache.clear()
          this.rpcInFlight.clear()
          this.uiStateHydratedFromHost = false
          this.resetMultiRepoCatalogCache()
          for (const key of Array.from(this.rpcCacheGen.keys())) {
            this.bumpCacheGen(key)
          }
        }

        for (const fn of this.clientEventListeners) {
          try {
            fn(topic, payload)
          } catch {
            // Ignore listener errors.
          }
        }
      })
      if (typeof unsub === 'function') {
        this.pushUnsubscribers.push(unsub)
      }
    }
  }

  onSettingsChanged(listener: (payload: Record<string, unknown>) => void): () => void {
    this.settingsChangeListeners.add(listener)
    return () => {
      this.settingsChangeListeners.delete(listener)
    }
  }

  onUiStateChanged(listener: (payload: Record<string, unknown>) => void): () => void {
    this.uiStateChangeListeners.add(listener)
    return () => {
      this.uiStateChangeListeners.delete(listener)
    }
  }

  onFsChanged(listener: (payload: Record<string, unknown>) => void): () => void {
    this.fsChangeListeners.add(listener)
    return () => {
      this.fsChangeListeners.delete(listener)
    }
  }

  onClientEvent(listener: (topic: string, payload: Record<string, unknown>) => void): () => void {
    this.clientEventListeners.add(listener)
    return () => {
      this.clientEventListeners.delete(listener)
    }
  }

  resolveWorkspacePathById(workspaceId: string): string | undefined {
    return this.workspaceById.get(workspaceId)?.path
  }

  mapFsChangedPayload(payload: Record<string, unknown>): {
    worktreePath: string
    events: Array<{ kind: 'create' | 'update' | 'delete' | 'rename' | 'overflow'; absolutePath: string }>
  } | null {
    const wsId = typeof payload.workspaceId === 'string' ? payload.workspaceId : ''
    const wsObj = wsId ? this.workspaceById.get(wsId) : undefined
    const worktreePath =
      typeof payload.worktreePath === 'string' && payload.worktreePath
        ? payload.worktreePath
        : wsObj?.path ?? ''
    if (!worktreePath) return null
    const rawPaths = Array.isArray(payload.paths)
      ? payload.paths.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : typeof payload.relativePath === 'string' && payload.relativePath
        ? [payload.relativePath]
        : []
    const rawKind = String(payload.kind ?? 'update').toLowerCase()
    const eventKind: 'create' | 'update' | 'delete' | 'rename' | 'overflow' =
      rawKind === 'create' || rawKind === 'delete' || rawKind === 'rename' || rawKind === 'overflow'
        ? rawKind
        : 'update'
    const events =
      rawPaths.length > 0
        ? rawPaths.map((rel) => ({
            kind: eventKind,
            absolutePath: joinWorkspacePath(worktreePath, rel)
          }))
        : [{ kind: 'overflow' as const, absolutePath: worktreePath }]
    return { worktreePath, events }
  }

  close(): void {
    // Shared HarpiaTransport stays alive across renderer remounts, but session listeners and caches reset.
    for (const unsub of this.pushUnsubscribers.splice(0)) {
      try {
        unsub()
      } catch {
        // Ignore teardown errors.
      }
    }
    this.settingsChangeListeners.clear()
    this.uiStateChangeListeners.clear()
    this.fsChangeListeners.clear()
    this.clientEventListeners.clear()
    this.nestedScanProgressListeners.clear()
    this.cancelledNestedScanIds.clear()
    this.sessionTabListeners.clear()
    this.sessionTabWorktreeListeners.clear()
    this.wakatimeStatusListeners.clear()
    this.layoutListeners.clear()
    this.resetMultiRepoCatalogCache()
    this.agentSessions.dispose()
  }

  onWakaTimeStatusChanged(listener: (snapshot: Record<string, unknown>) => void): () => void {
    this.wakatimeStatusListeners.add(listener)
    return () => {
      this.wakatimeStatusListeners.delete(listener)
    }
  }

  private emitWakaTimeStatus(snapshot: Record<string, unknown>): void {
    for (const listener of this.wakatimeStatusListeners) {
      try {
        listener(snapshot)
      } catch {
        // Ignore listener errors.
      }
    }
  }

  async getProjectsRaw(force = false): Promise<RawProject[]> {
    const { projects } = await this.refreshWorkspaceIndex(force)
    return projects
  }

  private bumpCacheGen(key: string): number {
    const next = (this.rpcCacheGen.get(key) ?? 0) + 1
    this.rpcCacheGen.set(key, next)
    return next
  }

  private cachedFetch<T>(
    key: string,
    ttlMs: number,
    fetcher: () => Promise<T>,
    force = false
  ): Promise<T> {
    const now = Date.now()
    if (!force) {
      const hit = this.rpcCache.get(key)
      if (hit && hit.expiresAt > now) {
        return Promise.resolve(hit.value as T)
      }
      const existing = this.rpcInFlight.get(key)
      if (existing) {
        return existing as Promise<T>
      }
    }
    const gen = force ? this.bumpCacheGen(key) : (this.rpcCacheGen.get(key) ?? 0)
    const promise = Promise.resolve()
      .then(fetcher)
      .then((value) => {
        if (ttlMs > 0 && (this.rpcCacheGen.get(key) ?? 0) === gen) {
          this.rpcCache.set(key, {
            expiresAt: Number.isFinite(ttlMs) ? Date.now() + ttlMs : Number.POSITIVE_INFINITY,
            value
          })
        }
        return value
      })
      .catch((error) => {
        // Never retain rejected promises in cache or in-flight map.
        if (this.rpcInFlight.get(key) === promise) {
          this.rpcInFlight.delete(key)
        }
        throw error
      })
      .finally(() => {
        if (this.rpcInFlight.get(key) === promise) {
          this.rpcInFlight.delete(key)
        }
      })
    this.rpcInFlight.set(key, promise)
    return promise
  }

  private invalidateCache(...prefixes: string[]): void {
    const matchingKeys = new Set<string>(prefixes)
    for (const key of this.rpcCache.keys()) {
      if (prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}:`))) {
        matchingKeys.add(key)
      }
    }
    for (const key of this.rpcInFlight.keys()) {
      if (prefixes.some((prefix) => key === prefix || key.startsWith(`${prefix}:`))) {
        matchingKeys.add(key)
      }
    }
    for (const key of matchingKeys) {
      this.rpcCache.delete(key)
      this.rpcInFlight.delete(key)
      this.bumpCacheGen(key)
    }
  }

  private invalidateCachesForMutation(method: string): void {
    const isRead =
      /\.(list|get|read|show|search|discover|status|check|preview|scan|history|diff|stat|info|catalog|runs|scanNested|checkHooks|probeMemberPath|getMultiRepoStatus|cancelNestedScan)$/i.test(
        method
      )
    if (isRead) return
    if (method.startsWith('profile.') || method.startsWith('profiles.')) {
      this.workspaceIndexGen += 1
      this.workspaceIndexCache = null
      this.refreshWorkspaceIndexPromise = null
      this.workspaceByPath.clear()
      this.workspaceById.clear()
      this.rpcCache.clear()
      this.rpcInFlight.clear()
      this.resetMultiRepoCatalogCache()
      for (const key of Array.from(this.rpcCacheGen.keys())) {
        this.bumpCacheGen(key)
      }
      this.agentSessions.invalidateCatalogCache()
      return
    }
    if (
      method.startsWith('repo.') ||
      method.startsWith('project.') ||
      method.startsWith('projectGroup.') ||
      method.startsWith('folderWorkspace.') ||
      method.startsWith('worktree.') ||
      method.startsWith('workspace.')
    ) {
      this.workspaceIndexGen += 1
      this.workspaceIndexCache = null
      this.refreshWorkspaceIndexPromise = null
    }
    if (method.startsWith('bot.') || method.startsWith('bots.')) {
      this.invalidateCache('bots.list')
    }
    if (method.startsWith('account.') || method.startsWith('accounts.')) {
      this.invalidateCache('accounts.list')
    }
    if (method.startsWith('skills.') || method.startsWith('plugin.') || method.startsWith('plugins.')) {
      this.invalidateCache('skills.list', 'skills.planBundledOrca')
    }
    if (method.startsWith('settings.')) {
      this.invalidateCache('settings.get')
    }
  }

  private getSystemInfoCached(): Promise<Record<string, unknown>> {
    return this.cachedFetch(
      'system.info',
      Number.POSITIVE_INFINITY,
      () =>
        this.transport.call('system.info', {}) as Promise<
          Record<string, unknown>
        >
    )
  }

  private getSkillsListCached(force = false): Promise<Array<Record<string, unknown>>> {
    return this.cachedFetch(
      'skills.list',
      5_000,
      async () => {
        const res = (await this.transport
          .call('skills.list', {})
          .catch(() => [])) as
          | { skills?: Array<Record<string, unknown>> }
          | Array<Record<string, unknown>>
        return Array.isArray(res) ? res : Array.isArray(res?.skills) ? res.skills : []
      },
      force
    )
  }

  private getAgentCatalogCached(
    force = false
  ): Promise<{ agents?: Array<{ id?: string; name?: string }> }> {
    return this.cachedFetch(
      'agent.catalog',
      30_000,
      async () => {
        const res = (await this.transport
          .call('agent.catalog', {})
          .catch(() => null)) as
          | { agents?: Array<{ id?: string; name?: string }> }
          | Array<{ id?: string; name?: string }>
          | null
        if (Array.isArray(res)) {
          return { agents: res }
        }
        return res ?? { agents: [] }
      },
      force
    )
  }

  private getInstalledAgentsCached(
    force = false
  ): Promise<{
    agents: Array<{ id: string; name?: string; installed: boolean; resolvedPath?: string | null }>
  }> {
    return this.cachedFetch(
      'agent.installed',
      30_000,
      async () => {
        const res = (await this.transport
          .call('agent.installed', {})
          .catch(() => null)) as
          | {
              agents?: Array<{
                id?: string
                name?: string
                installed?: boolean
                resolvedPath?: string | null
                definition?: { id?: string; name?: string }
              }>
            }
          | Array<{
              id?: string
              name?: string
              installed?: boolean
              resolvedPath?: string | null
              definition?: { id?: string; name?: string }
            }>
          | null
        const raw = Array.isArray(res) ? res : Array.isArray(res?.agents) ? res.agents : []
        const agents = raw
          .map((item) => {
            const id = item?.definition?.id ?? item?.id
            if (typeof id !== 'string' || !id) return null
            return {
              id,
              name: item?.definition?.name ?? item?.name,
              installed: item?.installed === true,
              resolvedPath: item?.resolvedPath ?? null
            }
          })
          .filter(
            (
              entry
            ): entry is {
              id: string
              name: string | undefined
              installed: boolean
              resolvedPath: string | null
            } => entry !== null
          )
        return { agents }
      },
      force
    )
  }

  private refreshWorkspaceIndex(
    force = false
  ): Promise<{ projects: RawProject[]; workspaces: RawWorkspace[] }> {
    if (!force && this.workspaceIndexCache && this.workspaceIndexCache.expiresAt > Date.now()) {
      return Promise.resolve(this.workspaceIndexCache.data)
    }
    if (!force && this.refreshWorkspaceIndexPromise) {
      return this.refreshWorkspaceIndexPromise
    }
    const gen = force ? ++this.workspaceIndexGen : this.workspaceIndexGen
    const inFlight = Promise.all([
      this.transport.call('project.list', {}) as Promise<
        { projects?: RawProject[] } | RawProject[]
      >,
      this.transport.call('workspace.list', {}) as Promise<
        { workspaces?: RawWorkspace[] } | RawWorkspace[]
      >
    ])
      .then(([projectsRes, workspacesRes]) => {
        const projects = Array.isArray(projectsRes) ? projectsRes : (projectsRes?.projects ?? [])
        const workspaces = Array.isArray(workspacesRes)
          ? workspacesRes
          : (workspacesRes?.workspaces ?? [])
        const data = { projects, workspaces }
        if (this.workspaceIndexGen === gen) {
          this.workspaceByPath.clear()
          this.workspaceById.clear()
          for (const ws of workspaces) {
            const normPath = normalizeWorkspacePath(ws.path)
            this.workspaceByPath.set(ws.path, ws)
            this.workspaceByPath.set(normPath, ws)
            this.workspaceById.set(ws.id, ws)
            this.workspaceById.set(`${ws.projectId}::${ws.path}`, ws)
            this.workspaceById.set(`${ws.projectId}::${normPath}`, ws)
          }
          this.workspaceIndexCache = { expiresAt: Date.now() + 15_000, data }
        }
        return data
      })
      .finally(() => {
        if (this.refreshWorkspaceIndexPromise === inFlight) {
          this.refreshWorkspaceIndexPromise = null
        }
      })
    this.refreshWorkspaceIndexPromise = inFlight
    return inFlight
  }

  private lookupWorkspaceInCache(raw: string): RawWorkspace | undefined {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    const clean = trimmed.startsWith('id:') ? trimmed.slice(3).trim() : trimmed
    if (!clean) return undefined

    const normClean = normalizeWorkspacePath(clean)
    const direct =
      this.workspaceById.get(clean) ??
      this.workspaceByPath.get(clean) ??
      this.workspaceByPath.get(normClean)
    if (direct) return direct

    const sepIdx = clean.indexOf('::')
    if (sepIdx >= 0) {
      const projectPart = clean.slice(0, sepIdx).trim()
      const pathPart = clean.slice(sepIdx + 2).trim()
      const normPathPart = normalizeWorkspacePath(pathPart)
      if (projectPart && normPathPart) {
        const compositeHit = this.workspaceById.get(`${projectPart}::${normPathPart}`)
        if (compositeHit) return compositeHit
      }
      if (pathPart) {
        const byPath =
          this.workspaceByPath.get(pathPart) ?? this.workspaceByPath.get(normPathPart)
        if (byPath) return byPath
      }
      return undefined
    }

    if (isLikelyFilesystemPath(clean)) {
      let bestMatch: RawWorkspace | undefined
      let bestLen = -1
      for (const [wsPath, ws] of this.workspaceByPath.entries()) {
        const normWsPath = normalizeWorkspacePath(wsPath)
        const prefix = normWsPath === '/' ? '/' : `${normWsPath}/`
        if (normClean === normWsPath || normClean.startsWith(prefix)) {
          if (normWsPath.length > bestLen) {
            bestLen = normWsPath.length
            bestMatch = ws
          }
        }
      }
      if (bestMatch) return bestMatch
    }

    return undefined
  }

  private extractWorkspaceSelectorCandidates(
    params: Record<string, unknown>
  ): Array<{ raw: string; allowDirectIdFallback: boolean }> {
    const out: Array<{ raw: string; allowDirectIdFallback: boolean }> = []
    const pushStr = (val: unknown, allowDirectIdFallback: boolean): void => {
      if (typeof val !== 'string') return
      const trimmed = val.trim()
      if (!trimmed) return
      out.push({ raw: trimmed, allowDirectIdFallback })
    }

    pushStr(params.workspaceId, true)
    pushStr(params.harpiaWorkspaceId, true)
    pushStr(params.worktreeId, true)

    if (typeof params.worktree === 'string') {
      pushStr(params.worktree, true)
    } else if (params.worktree && typeof params.worktree === 'object') {
      const wt = params.worktree as Record<string, unknown>
      pushStr(wt.harpiaWorkspaceId, true)
      pushStr(wt.workspaceId, true)
      pushStr(wt.worktreeId, true)
      pushStr(wt.id, true)
      pushStr(wt.worktreePath, false)
      pushStr(wt.repoPath, false)
      pushStr(wt.rootPath, false)
      pushStr(wt.path, false)
    }

    pushStr(params.worktreePath, false)
    pushStr(params.repoPath, false)
    pushStr(params.rootPath, false)
    pushStr(params.path, false)
    return out
  }

  async resolveWorktreeId(params: Record<string, unknown>): Promise<string | null> {
    const candidates = this.extractWorkspaceSelectorCandidates(params)
    if (candidates.length === 0) return null

    const tryCache = (): string | null => {
      for (const candidate of candidates) {
        const hit = this.lookupWorkspaceInCache(candidate.raw)
        if (hit) return hit.id
      }
      return null
    }

    const cachedHit = tryCache()
    if (cachedHit) return cachedHit

    const now = Date.now()
    const cacheFreshWithin1s =
      this.workspaceIndexCache !== null && this.workspaceIndexCache.expiresAt - now > 14_000
    try {
      await this.refreshWorkspaceIndex(!cacheFreshWithin1s && this.workspaceIndexCache !== null)
    } catch {
      // Fall back to direct-ID resolution if workspace.list is unavailable.
    }

    const refreshedHit = tryCache()
    if (refreshedHit) return refreshedHit

    for (const candidate of candidates) {
      if (!candidate.allowDirectIdFallback) continue
      const clean = candidate.raw.startsWith('id:')
        ? candidate.raw.slice(3).trim()
        : candidate.raw
      if (!clean || clean.includes('::') || isLikelyFilesystemPath(clean)) {
        continue
      }
      return clean
    }

    return null
  }

  private resolveWorkspaceId(selector: unknown): string | undefined {
    if (!selector) return undefined
    if (typeof selector === 'string') {
      const trimmed = selector.trim()
      if (!trimmed) return undefined
      const hit = this.lookupWorkspaceInCache(trimmed)
      if (hit) return hit.id
      const clean = trimmed.startsWith('id:') ? trimmed.slice(3).trim() : trimmed
      if (!clean || clean.includes('::')) return undefined
      return clean
    }
    if (typeof selector === 'object' && selector !== null) {
      const rec = selector as Record<string, unknown>
      if (typeof rec.harpiaWorkspaceId === 'string') return this.resolveWorkspaceId(rec.harpiaWorkspaceId)
      if (typeof rec.workspaceId === 'string') return this.resolveWorkspaceId(rec.workspaceId)
      if (typeof rec.worktreeId === 'string') return this.resolveWorkspaceId(rec.worktreeId)
      if (typeof rec.id === 'string') return this.resolveWorkspaceId(rec.id)
      if (typeof rec.worktreePath === 'string') return this.resolveWorkspaceId(rec.worktreePath)
      if (typeof rec.repoPath === 'string') return this.resolveWorkspaceId(rec.repoPath)
      if (typeof rec.rootPath === 'string') return this.resolveWorkspaceId(rec.rootPath)
      if (typeof rec.path === 'string') return this.resolveWorkspaceId(rec.path)
    }
    return undefined
  }

  private resolveTerminalUuid(selector: unknown): string {
    let raw = ''
    if (typeof selector === 'string' || typeof selector === 'number') {
      raw = String(selector)
    } else if (selector && typeof selector === 'object') {
      const rec = selector as Record<string, unknown>
      raw = String(rec.id ?? rec.handle ?? rec.ptyId ?? rec.terminalId ?? '')
    }
    return this.terminalUuidById.get(raw) ?? raw
  }

  private resolveTerminalChannelId(selector: unknown): number {
    if (typeof selector === 'number' && Number.isFinite(selector) && selector > 0) {
      return selector
    }
    let raw = ''
    if (typeof selector === 'string') {
      raw = selector
    } else if (selector && typeof selector === 'object') {
      const rec = selector as Record<string, unknown>
      if (typeof rec.channelId === 'number' && rec.channelId > 0) return rec.channelId
      if (typeof rec.ptyId === 'number' && rec.ptyId > 0) return rec.ptyId
      raw = String(rec.handle ?? rec.id ?? rec.ptyId ?? rec.terminalId ?? '')
    }
    if (!raw) return 0
    const cached = this.terminalChannelById.get(raw)
    if (cached && cached > 0) return cached
    const asNum = Number(raw)
    return Number.isFinite(asNum) && asNum > 0 ? asNum : 0
  }

  async call(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; force?: boolean; expectedConnectionEpoch?: number }
  ): Promise<RuntimeRpcResponse<unknown>> {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const response = await this.callInner(method, params, opts)
    const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt
    const errorMsg = !response.ok ? response.error?.message : undefined
    recordRpcCall(method, elapsedMs, response.ok, errorMsg)
    return response
  }

  private async callInner(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; force?: boolean; expectedConnectionEpoch?: number }
  ): Promise<RuntimeRpcResponse<unknown>> {
    const p = (params ?? {}) as Record<string, unknown>
    try {
      switch (method) {
        case 'status.get': {
          const status = await this.cachedFetch(
            'status.get',
            3_000,
            async () => {
              const info = await this.getSystemInfoCached()
              const rawOs = String(info?.os ?? 'linux').toLowerCase()
              const hostPlatform =
                rawOs === 'macos' || rawOs === 'darwin'
                  ? 'darwin'
                  : rawOs === 'windows' || rawOs === 'win32'
                    ? 'win32'
                    : 'linux'
              const nextStatus = {
                ready: true,
                runtimeId: 'harpia-local-runtime',
                rendererGraphEpoch: 1,
                graphStatus: 'ready' as const,
                authoritativeWindowId: 1,
                desktopWindowStatus: 'available' as const,
                liveTabCount: 0,
                liveLeafCount: 0,
                runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
                protocolVersion: RUNTIME_PROTOCOL_VERSION,
                serverProtocolVersion: RUNTIME_PROTOCOL_VERSION,
                capabilities: [...HARPIA_RUNTIME_CAPABILITIES],
                appVersion: String(info?.version ?? '0.1.0'),
                hostPlatform,
                machineName: 'Harpia Local',
                app: {
                  running: true,
                  version: String(info?.version ?? '0.1.0'),
                  platform: hostPlatform,
                  arch: String(info?.arch ?? 'x86_64')
                },
                runtime: {
                  id: 'harpia-local-runtime',
                  version: String(info?.version ?? '0.1.0'),
                  platform: hostPlatform,
                  protocolVersion: RUNTIME_PROTOCOL_VERSION,
                  capabilities: {
                    nativeChat: 1,
                    transcriptPending: 1,
                    transcriptSourceOrder: 1,
                    linkedItems: 1
                  }
                },
                graph: { ready: true }
              }
              this.statusSequence += 1
              const snapshot: RuntimeHostStatusSnapshot = {
                environmentId: this.environmentId,
                pairingRevision: this.pairingRevision,
                sequence: this.statusSequence,
                checkedAt: Date.now(),
                status: nextStatus as unknown as RuntimeHostStatusSnapshot['status'],
                verification: 'verified',
                transport: 'ready'
              }
              this.cachedStatus = snapshot
              this.publishStatus?.(snapshot)
              return nextStatus
            },
            opts?.force === true
          )
          return ok(status)
        }

        case 'project.list': {
          const projects = await this.listProjects(opts?.force === true)
          return ok({ projects })
        }

        case 'project.create': {
          const project = await this.createProject({
            id: typeof p.id === 'string' ? p.id : undefined,
            displayName: typeof p.displayName === 'string' ? p.displayName : 'Project',
            badgeColor: typeof p.badgeColor === 'string' ? p.badgeColor : undefined,
            repoIcon: (p.repoIcon as RepoIcon | null | undefined) ?? undefined,
            shortCode: typeof p.shortCode === 'string' ? p.shortCode : undefined,
            members: Array.isArray(p.members) ? (p.members as ProjectMember[]) : undefined,
            config:
              p.config && typeof p.config === 'object' ? (p.config as ProjectConfig) : undefined
          })
          return ok({ project })
        }

        case 'project.update': {
          const projectId =
            typeof p.projectId === 'string' && p.projectId.trim()
              ? p.projectId.trim()
              : typeof p.id === 'string' && p.id.trim()
                ? p.id.trim()
                : ''
          if (!projectId) {
            return err('invalid_params', 'projectId is required')
          }
          const updates =
            p.updates && typeof p.updates === 'object'
              ? (p.updates as ProjectUpdateArgs['updates'])
              : (p as ProjectUpdateArgs['updates'])
          const project = await this.updateProject({ projectId, updates })
          return ok({ project })
        }

        case 'project.deleteStandalone': {
          const projectId = typeof p.projectId === 'string' ? p.projectId.trim() : ''
          const project = projectId ? await this.deleteStandaloneProject({ projectId }) : null
          return ok({ project })
        }

        case 'project.probeMemberPath': {
          const memberPath = typeof p.path === 'string' ? p.path.trim() : ''
          if (!memberPath) {
            return err('invalid_params', 'Member path is required')
          }
          try {
            const probed = await this.probeMemberPath({ path: memberPath })
            return ok(probed)
          } catch (e) {
            return err('project_probe_member_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'project.getMultiRepoStatus': {
          const workspaceRoot = typeof p.workspaceRoot === 'string' ? p.workspaceRoot.trim() : ''
          if (!workspaceRoot) {
            return err('invalid_params', 'workspaceRoot is required')
          }
          try {
            const snapshot = await this.getMultiRepoStatus({
              worktreeId: typeof p.worktreeId === 'string' ? p.worktreeId : undefined,
              workspaceRoot,
              explicitMembers: Array.isArray(p.explicitMembers)
                ? (p.explicitMembers as TaskFolderMemberCheckout[])
                : undefined,
              discoverNested:
                typeof p.discoverNested === 'boolean' ? p.discoverNested : undefined,
              maxDepth: typeof p.maxDepth === 'number' ? p.maxDepth : undefined,
              ignoreRelativePaths: Array.isArray(p.ignoreRelativePaths)
                ? p.ignoreRelativePaths.map(String)
                : undefined
            })
            return ok(snapshot)
          } catch (e) {
            return err(
              'project_multi_repo_status_failed',
              e instanceof Error ? e.message : String(e)
            )
          }
        }

        case 'project.commitCompanionMember': {
          const memberRootPath = String(p.memberRootPath ?? p.path ?? '').trim()
          const message = String(p.message ?? '').trim()
          if (!memberRootPath || !message) {
            return err('invalid_params', 'memberRootPath and message are required')
          }
          try {
            const res = await this.commitCompanionMember({
              worktreeId: String(p.worktreeId ?? ''),
              memberRootPath,
              message,
              stageAllIfIndexEmpty:
                typeof p.stageAllIfIndexEmpty === 'boolean' ? p.stageAllIfIndexEmpty : undefined
            })
            return ok(res)
          } catch (e) {
            return err('companion_commit_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'project.pushCompanionMember': {
          const memberRootPath = String(p.memberRootPath ?? p.path ?? '').trim()
          if (!memberRootPath) {
            return err('invalid_params', 'memberRootPath is required')
          }
          try {
            const res = await this.pushCompanionMember({
              worktreeId: String(p.worktreeId ?? ''),
              memberRootPath
            })
            return ok(res)
          } catch (e) {
            return err('companion_push_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'project.getCompanionFileDiff': {
          const memberRootPath = String(p.memberRootPath ?? p.path ?? '').trim()
          const filePath = String(p.filePath ?? p.relativePath ?? '').trim()
          if (!memberRootPath || !filePath) {
            return err('invalid_params', 'memberRootPath and filePath are required')
          }
          try {
            const res = await this.getCompanionFileDiff({
              worktreeId: String(p.worktreeId ?? ''),
              memberRootPath,
              filePath,
              untracked: typeof p.untracked === 'boolean' ? p.untracked : undefined
            })
            return ok(res)
          } catch (e) {
            return err('companion_diff_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'repo.list': {
          const [{ projects }, catalog] = await Promise.all([
            this.refreshWorkspaceIndex(opts?.force === true),
            this.ensureMultiRepoCatalogLoaded(opts?.force === true)
          ])
          const orderIndex = new Map<string, number>()
          catalog.repoOrder.forEach((id, idx) => orderIndex.set(id, idx))
          const sortedProjects =
            orderIndex.size > 0
              ? [...projects].sort((a, b) => {
                  const ai = orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER
                  const bi = orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER
                  return ai - bi
                })
              : projects
          return ok({
            repos: sortedProjects.map((proj) => this.mapProjectToRepoWithCatalog(proj, catalog))
          })
        }

        case 'repo.clone': {
          const url = typeof p.url === 'string' ? p.url.trim() : ''
          const destination = String(p.destination ?? p.destinationPath ?? p.targetDir ?? '').trim()
          const folderName =
            typeof p.folderName === 'string' && p.folderName.trim()
              ? p.folderName.trim()
              : typeof p.name === 'string' && p.name.trim()
                ? p.name.trim()
                : undefined
          if (!url || !destination) {
            return err('invalid_params', 'url and destination are required for repo.clone')
          }
          try {
            const cloned = (await this.transport.call('git.clone', {
              url,
              destination,
              ...(folderName ? { folderName } : {})
            })) as { path?: string; displayName?: string; branch?: string | null }
            const clonedPath = typeof cloned?.path === 'string' ? cloned.path : ''
            if (!clonedPath) {
              return err('git_clone_failed', 'git.clone did not return a repository path')
            }
            const added = (await this.transport.call('project.add', {
              rootPath: clonedPath,
              name: cloned.displayName ?? folderName ?? null,
              icon: null,
              groupName: null
            })) as { project?: RawProject } & RawProject
            const project = added?.project ?? added
            const catalog = await this.ensureMultiRepoCatalogLoaded()
            this.invalidateWorkspaceIndex()
            await this.refreshWorkspaceIndex(true)
            return ok({ repo: this.mapProjectToRepoWithCatalog(project, catalog) })
          } catch (e) {
            return err('git_clone_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'repo.reorder': {
          const orderedIds = Array.isArray(p.orderedIds)
            ? p.orderedIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : []
          const catalog = await this.ensureMultiRepoCatalogLoaded()
          catalog.repoOrder = orderedIds
          await this.persistMultiRepoCatalog()
          return ok({ ok: true, orderedIds })
        }

        case 'repo.sparsePresets': {
          const rawRepoId = String(p.repoId ?? p.repo ?? '').trim()
          const repoId = rawRepoId.startsWith('id:') ? rawRepoId.slice(3).trim() : rawRepoId
          const catalog = await this.ensureMultiRepoCatalogLoaded(opts?.force === true)
          const presets = repoId ? (catalog.sparsePresetsByRepo[repoId] ?? []) : []
          return ok({ presets: presets.map((item) => ({ ...item })) })
        }

        case 'repo.saveSparsePreset': {
          const rawRepoId = String(p.repoId ?? p.repo ?? '').trim()
          const repoId = rawRepoId.startsWith('id:') ? rawRepoId.slice(3).trim() : rawRepoId
          const name = String(p.name ?? '').trim()
          const directories = Array.isArray(p.directories)
            ? p.directories.map(String).filter(Boolean)
            : []
          if (!repoId || !name) {
            return err('invalid_params', 'repoId and name are required')
          }
          const catalog = await this.ensureMultiRepoCatalogLoaded()
          const existingList = catalog.sparsePresetsByRepo[repoId] ?? []
          const now = Date.now()
          const requestedId = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : ''
          const existingIdx = requestedId
            ? existingList.findIndex((item) => item.id === requestedId)
            : -1
          const preset: SparsePreset =
            existingIdx >= 0
              ? {
                  ...existingList[existingIdx]!,
                  repoId,
                  name,
                  directories,
                  updatedAt: now
                }
              : {
                  id: requestedId || `sparse_${now}_${Math.random().toString(36).slice(2, 7)}`,
                  repoId,
                  name,
                  directories,
                  createdAt: now,
                  updatedAt: now
                }
          if (existingIdx >= 0) {
            existingList[existingIdx] = preset
          } else {
            existingList.push(preset)
          }
          catalog.sparsePresetsByRepo[repoId] = existingList
          await this.persistMultiRepoCatalog()
          return ok({ preset, presets: existingList.map((item) => ({ ...item })) })
        }

        case 'repo.removeSparsePreset': {
          const rawRepoId = String(p.repoId ?? p.repo ?? '').trim()
          const repoId = rawRepoId.startsWith('id:') ? rawRepoId.slice(3).trim() : rawRepoId
          const presetId = String(p.presetId ?? p.id ?? '').trim()
          if (!repoId || !presetId) {
            return err('invalid_params', 'repoId and presetId are required')
          }
          const catalog = await this.ensureMultiRepoCatalogLoaded()
          const current = catalog.sparsePresetsByRepo[repoId] ?? []
          catalog.sparsePresetsByRepo[repoId] = current.filter((item) => item.id !== presetId)
          await this.persistMultiRepoCatalog()
          return ok({ removed: true, presets: catalog.sparsePresetsByRepo[repoId] })
        }

        case 'repo.add': {
          const added = (await this.transport.call('project.add', {
            rootPath: String(p.path ?? p.rootPath ?? ''),
            name: typeof p.displayName === 'string' && p.displayName.trim() ? p.displayName.trim() : null,
            icon: null,
            groupName: null
          })) as { project?: RawProject } & RawProject
          const project = added.project ?? added
          const catalog = await this.ensureMultiRepoCatalogLoaded()
          if (p.kind === 'folder' && project.id) {
            catalog.repoOverridesById[project.id] = {
              ...(catalog.repoOverridesById[project.id] ?? {}),
              kind: 'folder'
            }
            await this.persistMultiRepoCatalog()
          }
          this.invalidateWorkspaceIndex()
          await this.refreshWorkspaceIndex(true)
          return ok({ repo: this.mapProjectToRepoWithCatalog(project, catalog) })
        }

        case 'repo.update': {
          const rawId =
            (typeof p.repo === 'string' && p.repo) ||
            (typeof p.repoId === 'string' && p.repoId) ||
            (typeof p.projectId === 'string' && p.projectId) ||
            (typeof p.id === 'string' && p.id) ||
            ''
          const projectId = rawId.startsWith('id:') ? rawId.slice(3).trim() : rawId.trim()
          if (!projectId) {
            return err('invalid_params', 'Project not found')
          }
          const updates =
            p.updates && typeof p.updates === 'object' ? (p.updates as Record<string, unknown>) : p
          try {
            const repo = await this.updateRepoMetadata(projectId, updates)
            return ok({ repo })
          } catch (e) {
            return err('project_update_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'repo.remove': {
          const rawId = String(p.repo ?? p.repoId ?? p.id ?? '')
          const id = rawId.startsWith('id:') ? rawId.slice(3).trim() : rawId.trim()
          await this.transport.call('project.remove', { id })
          const catalog = await this.ensureMultiRepoCatalogLoaded()
          let catalogChanged = false
          if (id in catalog.repoOverridesById) {
            delete catalog.repoOverridesById[id]
            catalogChanged = true
          }
          if (id in catalog.projectsById) {
            delete catalog.projectsById[id]
            catalogChanged = true
          }
          if (catalogChanged) {
            await this.persistMultiRepoCatalog()
          }
          this.invalidateWorkspaceIndex()
          await this.refreshWorkspaceIndex(true)
          return ok({ removed: true })
        }

        case 'repo.gitAvailable':
          return ok({ available: true })

        case 'repo.hooksCheck':
          return ok({ hasSetupScript: false, hasArchiveScript: false, trusted: true })

        case 'projectGroup.list': {
          const groups = await this.listProjectGroups(opts?.force === true)
          return ok({ groups })
        }

        case 'projectGroup.create': {
          const group = await this.createProjectGroup({
            name: typeof p.name === 'string' ? p.name : 'Group',
            parentPath:
              typeof p.parentPath === 'string' || p.parentPath === null ? p.parentPath : undefined,
            connectionId:
              typeof p.connectionId === 'string' || p.connectionId === null
                ? p.connectionId
                : undefined,
            parentGroupId:
              typeof p.parentGroupId === 'string' || p.parentGroupId === null
                ? p.parentGroupId
                : undefined,
            createdFrom:
              p.createdFrom === 'manual' ||
              p.createdFrom === 'folder-scan' ||
              p.createdFrom === 'migration'
                ? p.createdFrom
                : undefined
          })
          return ok({ group })
        }

        case 'projectGroup.update': {
          const groupId = typeof p.groupId === 'string' ? p.groupId.trim() : ''
          const updates =
            p.updates && typeof p.updates === 'object' ? (p.updates as ProjectGroupUpdate) : {}
          const group = groupId ? await this.updateProjectGroup({ groupId, updates }) : null
          return ok({ group })
        }

        case 'projectGroup.updateMany': {
          const mutations = Array.isArray(p.mutations)
            ? (p.mutations as readonly ProjectGroupMutation[])
            : []
          const groups = await this.updateManyProjectGroups({ mutations })
          return ok({ groups })
        }

        case 'projectGroup.delete': {
          const groupId = typeof p.groupId === 'string' ? p.groupId.trim() : ''
          const deleted = groupId ? await this.deleteProjectGroup({ groupId }) : false
          return ok({ deleted })
        }

        case 'projectGroup.moveProject': {
          const rawProjectId =
            (typeof p.projectId === 'string' && p.projectId) ||
            (typeof p.repo === 'string' && p.repo) ||
            (typeof p.repoId === 'string' && p.repoId) ||
            ''
          const projectId = rawProjectId.startsWith('id:')
            ? rawProjectId.slice(3).trim()
            : rawProjectId.trim()
          const groupId = typeof p.groupId === 'string' && p.groupId.trim() ? p.groupId.trim() : null
          const order = typeof p.order === 'number' ? p.order : undefined
          const repo = projectId
            ? await this.moveProjectToGroup({ projectId, groupId, order })
            : null
          return ok({ repo })
        }

        case 'projectGroup.upgradeToMultiRepoProject': {
          const groupId = typeof p.groupId === 'string' ? p.groupId.trim() : ''
          const result = groupId
            ? await this.upgradeProjectGroupToMultiRepoProject({ groupId })
            : { upgraded: false }
          return ok(result)
        }

        case 'projectGroup.scanNested': {
          const scanPath = typeof p.path === 'string' ? p.path.trim() : ''
          if (!scanPath) {
            return err('invalid_params', 'Scan path is required')
          }
          try {
            const options =
              p.options && typeof p.options === 'object'
                ? (p.options as Record<string, unknown>)
                : {
                    ...(typeof p.maxDepth === 'number' ? { maxDepth: p.maxDepth } : {}),
                    ...(typeof p.maxRepos === 'number' ? { maxRepos: p.maxRepos } : {}),
                    ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {})
                  }
            const scan = await this.scanNestedRepos({
              path: scanPath,
              connectionId: typeof p.connectionId === 'string' ? p.connectionId : undefined,
              scanId: typeof p.scanId === 'string' ? p.scanId : undefined,
              options
            })
            return ok(scan)
          } catch (e) {
            return err('nested_repo_scan_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'projectGroup.cancelNestedScan': {
          const scanId = typeof p.scanId === 'string' ? p.scanId.trim() : ''
          return ok({ cancelled: scanId ? this.cancelNestedScan(scanId) : false })
        }

        case 'projectGroup.importNested': {
          const parentPath = typeof p.parentPath === 'string' ? p.parentPath.trim() : ''
          const groupName = typeof p.groupName === 'string' ? p.groupName : ''
          const projectPaths = Array.isArray(p.projectPaths)
            ? p.projectPaths.filter((entry): entry is string => typeof entry === 'string')
            : []
          const mode: ProjectGroupImportMode =
            p.mode === 'project' || p.mode === 'group' || p.mode === 'separate'
              ? p.mode
              : 'separate'
          if (!parentPath && projectPaths.length === 0) {
            return ok({
              projects: [],
              importedCount: 0,
              alreadyKnownCount: 0,
              failedCount: 0
            })
          }
          try {
            const result = await this.importNestedRepos({
              parentPath,
              groupName,
              projectPaths,
              connectionId: typeof p.connectionId === 'string' ? p.connectionId : undefined,
              scanId: typeof p.scanId === 'string' ? p.scanId : undefined,
              mode
            })
            return ok(result)
          } catch (e) {
            return err('nested_repo_import_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'projectGroup.checkHooks': {
          const groupId = typeof p.groupId === 'string' ? p.groupId : ''
          const background = typeof p.background === 'boolean' ? p.background : undefined
          return ok(await this.checkProjectGroupHooks({ groupId, background }))
        }

        case 'folderWorkspace.list': {
          const folderWorkspaces = await this.listFolderWorkspaces(opts?.force === true)
          return ok({ folderWorkspaces, workspaces: folderWorkspaces })
        }

        case 'folderWorkspace.get': {
          const folderWorkspaceId = String(p.folderWorkspaceId ?? p.id ?? '').trim()
          const folderWorkspace = folderWorkspaceId
            ? await this.getFolderWorkspace({ folderWorkspaceId })
            : null
          return ok({ folderWorkspace })
        }

        case 'folderWorkspace.getPathStatus': {
          const status = await this.getFolderWorkspacePathStatus(
            p as FolderWorkspacePathStatusRequest | { path?: string; folderWorkspaceId?: string; projectGroupId?: string }
          )
          return ok(status)
        }

        case 'folderWorkspace.create': {
          try {
            const created = await this.createFolderWorkspace(p)
            return ok(created)
          } catch (e) {
            return err('folder_workspace_create_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'folderWorkspace.update': {
          const folderWorkspaceId = String(p.folderWorkspaceId ?? p.id ?? '').trim()
          if (!folderWorkspaceId) {
            return err('invalid_params', 'folderWorkspaceId is required')
          }
          const updates =
            p.updates && typeof p.updates === 'object' ? (p.updates as Record<string, unknown>) : p
          const updated = await this.updateFolderWorkspace({ folderWorkspaceId, updates })
          return ok({ folderWorkspace: updated })
        }

        case 'folderWorkspace.delete': {
          const folderWorkspaceId = String(p.folderWorkspaceId ?? p.id ?? '').trim()
          if (!folderWorkspaceId) {
            return err('invalid_params', 'folderWorkspaceId is required')
          }
          const result = await this.deleteFolderWorkspace({ folderWorkspaceId })
          return ok(result)
        }

        case 'folderWorkspace.addRepo': {
          const folderWorkspaceId = String(p.folderWorkspaceId ?? '').trim()
          const repoId = String(p.repoId ?? '').trim()
          if (!folderWorkspaceId || !repoId) {
            return err('invalid_params', 'folderWorkspaceId and repoId are required')
          }
          try {
            const result = await this.addRepoToFolderWorkspace({ folderWorkspaceId, repoId })
            return ok(result)
          } catch (e) {
            return err('folder_workspace_add_repo_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'folderWorkspace.removeRepo': {
          const folderWorkspaceId = String(p.folderWorkspaceId ?? '').trim()
          const repoId = String(p.repoId ?? '').trim()
          if (!folderWorkspaceId || !repoId) {
            return err('invalid_params', 'folderWorkspaceId and repoId are required')
          }
          try {
            const result = await this.removeRepoFromFolderWorkspace({ folderWorkspaceId, repoId })
            return ok(result)
          } catch (e) {
            return err('folder_workspace_remove_repo_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'session.tabs.list': {
          this.ensureSessionTabsHydrated()
          const wtId =
            typeof p.worktree === 'string'
              ? p.worktree
              : typeof p.worktreeId === 'string'
                ? p.worktreeId
                : ''
          const snapshot = this.buildWorktreeTabsSnapshot(wtId)
          return ok({
            ...snapshot,
            version: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.listAll': {
          this.ensureSessionTabsHydrated()
          return ok({
            tabs: Array.from(this.openTabs.values()),
            version: this.tabSnapshotVersion,
            snapshots: this.buildAllWorktreeTabsSnapshots(),
            authoritative: true,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.activate': {
          this.ensureSessionTabsHydrated()
          const tabId = String(p.tabId ?? p.id ?? '').trim()
          const wtId =
            typeof p.worktree === 'string'
              ? p.worktree
              : typeof p.worktreeId === 'string'
                ? p.worktreeId
                : String(this.openTabs.get(tabId)?.worktreeId ?? '')
          if (tabId && wtId) {
            this.activeTabIdByWorktree.set(wtId, tabId)
          }
          this.bumpSessionTabsVersion(wtId || undefined)
          const snapshot = this.buildWorktreeTabsSnapshot(wtId)
          return ok({
            ...snapshot,
            activated: true,
            version: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.close': {
          this.ensureSessionTabsHydrated()
          const tabId = String(p.tabId ?? p.id ?? '').trim()
          const existing = this.openTabs.get(tabId)
          const wtId =
            typeof existing?.worktreeId === 'string'
              ? existing.worktreeId
              : typeof p.worktree === 'string'
                ? p.worktree
                : typeof p.worktreeId === 'string'
                  ? p.worktreeId
                  : ''
          if (existing) {
            this.openTabs.delete(tabId)
            this.closedTabsStack.push({ ...existing, closedAt: Date.now() })
            if (this.closedTabsStack.length > 50) {
              this.closedTabsStack.splice(0, this.closedTabsStack.length - 50)
            }
            if (wtId && this.activeTabIdByWorktree.get(wtId) === tabId) {
              const nextTab = Array.from(this.openTabs.values()).find(
                (t) => String(t.worktreeId ?? '') === wtId
              )
              if (nextTab && typeof nextTab.id === 'string') {
                this.activeTabIdByWorktree.set(wtId, nextTab.id)
              } else {
                this.activeTabIdByWorktree.delete(wtId)
              }
            }
            this.bumpSessionTabsVersion(wtId || undefined)
            if (typeof existing.ptyId === 'string') {
              const uuid = this.resolveTerminalUuid(existing.ptyId)
              void this.transport.call('terminal.kill', { id: uuid }).catch(() => {})
            }
          }
          return ok({
            closed: true,
            retirementConfirmed: true,
            version: this.tabSnapshotVersion,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.move': {
          this.ensureSessionTabsHydrated()
          const tabId = String(p.tabId ?? p.id ?? '').trim()
          const tab = this.openTabs.get(tabId)
          const targetGroupId =
            typeof p.targetGroupId === 'string' && p.targetGroupId.trim()
              ? p.targetGroupId.trim()
              : undefined
          const wtId =
            typeof tab?.worktreeId === 'string'
              ? tab.worktreeId
              : typeof p.worktree === 'string'
                ? p.worktree
                : typeof p.worktreeId === 'string'
                  ? p.worktreeId
                  : ''
          if (tab) {
            const updated: Record<string, unknown> = {
              ...tab,
              ...(targetGroupId ? { groupId: targetGroupId } : {}),
              ...(typeof p.index === 'number' ? { sortOrder: p.index } : {})
            }
            this.openTabs.set(tabId, updated)
          }
          if (Array.isArray(p.tabOrder)) {
            p.tabOrder.forEach((idVal, idx) => {
              const id = String(idVal ?? '')
              const entry = this.openTabs.get(id)
              if (entry) {
                this.openTabs.set(id, { ...entry, sortOrder: idx })
              }
            })
          }
          this.bumpSessionTabsVersion(wtId || undefined)
          return ok({
            moved: true,
            version: this.tabSnapshotVersion,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.movePaneToNewTab': {
          this.ensureSessionTabsHydrated()
          const sourceTabId = String(p.tabId ?? p.sourceTabId ?? '').trim()
          const leafId = String(p.leafId ?? p.paneId ?? '').trim()
          const source = this.openTabs.get(sourceTabId)
          const wtId =
            typeof p.worktree === 'string'
              ? p.worktree
              : typeof p.worktreeId === 'string'
                ? p.worktreeId
                : typeof source?.worktreeId === 'string'
                  ? source.worktreeId
                  : ''
          const newTabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
          const newTab: Record<string, unknown> = {
            ...(source ?? {}),
            id: newTabId,
            parentTabId: newTabId,
            leafId: leafId || `leaf-${newTabId}`,
            type: typeof source?.type === 'string' ? source.type : 'terminal',
            worktreeId: wtId,
            title:
              typeof p.title === 'string' && p.title.trim()
                ? p.title.trim()
                : typeof source?.title === 'string'
                  ? source.title
                  : 'Terminal',
            sortOrder: this.openTabs.size,
            createdAt: Date.now()
          }
          this.openTabs.set(newTabId, newTab)
          if (wtId) {
            this.activeTabIdByWorktree.set(wtId, newTabId)
          }
          this.bumpSessionTabsVersion(wtId || undefined)
          return ok({
            moved: true,
            tabId: newTabId,
            tab: newTab,
            version: this.tabSnapshotVersion,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.reopenClosed': {
          this.ensureSessionTabsHydrated()
          const wtFilter =
            typeof p.worktree === 'string' && p.worktree.trim()
              ? p.worktree.trim()
              : typeof p.worktreeId === 'string' && p.worktreeId.trim()
                ? p.worktreeId.trim()
                : ''
          let idx = this.closedTabsStack.length - 1
          while (idx >= 0) {
            const candidate = this.closedTabsStack[idx]
            if (!wtFilter || String(candidate?.worktreeId ?? '') === wtFilter) {
              break
            }
            idx -= 1
          }
          if (idx < 0) {
            return ok({ reopened: false })
          }
          const [restored] = this.closedTabsStack.splice(idx, 1)
          const tabId = String(restored?.id ?? `tab-${Date.now()}`)
          const tab: Record<string, unknown> = {
            ...restored,
            id: tabId,
            reopenedAt: Date.now()
          }
          const wtId = String(tab.worktreeId ?? wtFilter)
          this.openTabs.set(tabId, tab)
          if (wtId) {
            this.activeTabIdByWorktree.set(wtId, tabId)
          }
          this.bumpSessionTabsVersion(wtId || undefined)
          return ok({
            reopened: true,
            tabId,
            tab,
            version: this.tabSnapshotVersion,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.setTabProps': {
          this.ensureSessionTabsHydrated()
          const tabId = String(p.tabId ?? p.id ?? '').trim()
          const existing = this.openTabs.get(tabId)
          const props =
            p.props && typeof p.props === 'object' ? (p.props as Record<string, unknown>) : p
          const wtId =
            typeof existing?.worktreeId === 'string'
              ? existing.worktreeId
              : typeof p.worktree === 'string'
                ? p.worktree
                : typeof p.worktreeId === 'string'
                  ? p.worktreeId
                  : ''
          const updated: Record<string, unknown> = {
            ...(existing ?? { id: tabId, worktreeId: wtId, type: 'terminal' }),
            ...(props.title !== undefined ? { title: props.title } : {}),
            ...(props.customTitle !== undefined ? { customTitle: props.customTitle } : {}),
            ...(props.color !== undefined ? { color: props.color } : {}),
            ...(props.isPinned !== undefined ? { isPinned: Boolean(props.isPinned) } : {}),
            ...(props.groupId !== undefined ? { groupId: props.groupId } : {})
          }
          if (tabId) {
            this.openTabs.set(tabId, updated)
          }
          this.bumpSessionTabsVersion(wtId || undefined)
          return ok({
            updated: true,
            tab: updated,
            version: this.tabSnapshotVersion,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.updatePaneLayout': {
          this.ensureSessionTabsHydrated()
          const tabId = String(p.tabId ?? p.id ?? '').trim()
          const existing = this.openTabs.get(tabId)
          const wtId =
            typeof existing?.worktreeId === 'string'
              ? existing.worktreeId
              : typeof p.worktree === 'string'
                ? p.worktree
                : typeof p.worktreeId === 'string'
                  ? p.worktreeId
                  : ''
          if (tabId && existing) {
            const updated: Record<string, unknown> = {
              ...existing,
              ...(p.layout !== undefined ? { layout: p.layout } : {}),
              ...(p.activeLeafId !== undefined ? { activeLeafId: p.activeLeafId } : {})
            }
            this.openTabs.set(tabId, updated)
          }
          this.bumpSessionTabsVersion(wtId || undefined)
          return ok({
            updated: true,
            version: this.tabSnapshotVersion,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'layout.apply': {
          const uiState = this.readUiStateCached()
          const wtKey =
            typeof p.worktree === 'string' && p.worktree.trim()
              ? p.worktree.trim()
              : typeof p.worktreeId === 'string' && p.worktreeId.trim()
                ? p.worktreeId.trim()
                : '__global__'
          const existingLayouts =
            uiState.workspaceLayouts &&
            typeof uiState.workspaceLayouts === 'object' &&
            !Array.isArray(uiState.workspaceLayouts)
              ? (uiState.workspaceLayouts as Record<string, unknown>)
              : {}
          const patchPayload =
            p.patch && typeof p.patch === 'object'
              ? (p.patch as Record<string, unknown>)
              : p.layout && typeof p.layout === 'object'
                ? (p.layout as Record<string, unknown>)
                : p
          const prevWtLayout =
            existingLayouts[wtKey] && typeof existingLayouts[wtKey] === 'object'
              ? (existingLayouts[wtKey] as Record<string, unknown>)
              : {}
          this.cachedUiState = {
            ...uiState,
            workspaceLayouts: {
              ...existingLayouts,
              [wtKey]: {
                ...prevWtLayout,
                ...patchPayload,
                updatedAt: Date.now()
              }
            }
          }
          this.scheduleUiStatePersist()
          await this.flushUiStateSave()
          return ok({
            applied: true,
            ok: true,
            revision: this.uiStateRevision ?? 1
          })
        }

        case 'workspacePorts.scan': {
          const scanResult = await this.cachedFetch(
            'workspacePorts.scan',
            2_500,
            async () => {
              const [raw, info] = await Promise.all([
                this.transport.call('terminal.ports', {}).catch(() => []),
                this.getSystemInfoCached().catch(() => ({ os: 'linux' }))
              ])
              const rawList = Array.isArray(raw) ? raw : []
              const ports = rawList
                .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
                .map((item, idx) => {
                  const port = Number(item.port ?? 0)
                  const bindHost = String(item.bindHost ?? item.host ?? '127.0.0.1')
                  const connectHost =
                    bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '*'
                      ? 'localhost'
                      : bindHost
                  const protoRaw = String(item.protocol ?? 'http').toLowerCase()
                  const protocol: 'http' | 'https' | 'unknown' =
                    protoRaw === 'https' ? 'https' : protoRaw === 'http' ? 'http' : 'unknown'
                  const pid = typeof item.pid === 'number' ? item.pid : undefined
                  return {
                    id: String(item.id ?? `port-${connectHost}-${port}-${pid ?? idx}`),
                    bindHost,
                    connectHost,
                    port,
                    ...(pid !== undefined ? { pid } : {}),
                    ...(typeof item.processName === 'string'
                      ? { processName: item.processName }
                      : {}),
                    protocol,
                    kind: 'external' as const
                  }
                })
                .filter((entry) => entry.port > 0)
              return {
                platform: normalizeHostPlatform(info?.os),
                scannedAt: Date.now(),
                ports
              }
            },
            opts?.force === true
          )
          return ok(scanResult)
        }

        case 'accounts.list': {
          const snapshot = await this.cachedFetch(
            'accounts.list',
            3_000,
            async () => {
              const raw = await this.transport
                .call<unknown[]>('account.list', {})
                .catch(() => [] as unknown[])
              return buildAccountsSnapshotFromRaw(normalizeRawAccounts(raw))
            },
            opts?.force === true
          )
          return ok(snapshot)
        }

        case 'ssh.listTargetSummaries':
          return ok({ targets: [] })

        case 'linear.status':
        case 'linear.readStatus':
        case 'linear.getStatus': {
          try {
            const raw = await this.transport.call('linear.status', {})
            return ok(mapRustLinearStatus(raw))
          } catch {
            return ok({ connected: false, authenticated: false })
          }
        }

        case 'jira.status': {
          const configs = await this.transport
            .call<Array<Record<string, unknown>>>('connector.config.list', {})
            .catch(() => [] as Array<Record<string, unknown>>)
          const matching = (Array.isArray(configs) ? configs : []).filter(
            (c) => String(c.provider ?? '').toLowerCase() === 'jira'
          )
          return ok({
            connected: matching.length > 0,
            authenticated: matching.length > 0,
            sites: matching.map((c) => ({
              id: String(c.id ?? ''),
              name: String(c.label ?? 'Jira'),
              url: typeof c.baseUrl === 'string' ? c.baseUrl : ''
            }))
          })
        }

        case 'agentCliUpdate.check':
          return ok({ updates: [] })

        case 'worktree.activate':
          return ok({ activated: true })

        case 'git.checkIgnored': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath ?? p.path)
          const paths = Array.isArray(p.paths) ? p.paths.map(String) : []
          if (!wsId || paths.length === 0) return ok([])
          const res = (await this.transport
            .call('git.checkIgnored', { workspaceId: wsId, paths })
            .catch(() => [])) as { ignored?: string[] } | string[]
          return ok(Array.isArray(res) ? res : (res?.ignored ?? []))
        }

        case 'git.upstreamStatus': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath ?? p.path)
          if (!wsId) return ok({ hasUpstream: false, upstreamName: null, ahead: 0, behind: 0 })
          const res = (await this.transport
            .call('git.upstreamStatus', { workspaceId: wsId })
            .catch(() => null)) as Record<string, unknown> | null
          if (!res) return ok({ hasUpstream: false, upstreamName: null, ahead: 0, behind: 0 })
          const upstreamName =
            typeof res.upstream === 'string' && res.upstream
              ? res.upstream
              : typeof res.upstreamName === 'string' && res.upstreamName
                ? res.upstreamName
                : null
          return ok({
            hasUpstream: Boolean(res.hasUpstream ?? upstreamName),
            upstreamName,
            upstream: upstreamName,
            ahead: Number(res.ahead ?? 0),
            behind: Number(res.behind ?? 0)
          })
        }

        case 'bots.chats.own':
          return ok({ chats: [] })

        case 'agentSession.createSupport':
          return ok({ supported: true, reason: null })

        case 'worktree.detectedList': {
          const { workspaces } = await this.refreshWorkspaceIndex()
          const repoId = typeof p.repo === 'string' ? p.repo : typeof p.repoId === 'string' ? p.repoId : ''
          const filtered = repoId
            ? workspaces.filter((w) => w.projectId === repoId)
            : workspaces
          return ok({
            repoId,
            authoritative: true,
            source: 'session-fallback',
            worktrees: filtered.map(mapWorkspaceToWorktree)
          })
        }

        case 'worktree.lineageList': {
          const catalog = await this.ensureMultiRepoCatalogLoaded(opts?.force === true)
          return ok({
            lineage: { ...catalog.worktreeLineage },
            workspaceLineage: { ...catalog.workspaceLineage }
          })
        }

        case 'worktree.list':
        case 'worktree.listDetected': {
          const { workspaces } = await this.refreshWorkspaceIndex()
          const repoFilter = typeof p.repo === 'string' ? p.repo : typeof p.repoId === 'string' ? p.repoId : null
          const filtered = repoFilter
            ? workspaces.filter((w) => w.projectId === repoFilter)
            : workspaces
          return ok({ worktrees: filtered.map(mapWorkspaceToWorktree) })
        }

        case 'worktree.create': {
          const rawRepo = String(p.repo ?? p.repoId ?? '')
          const projectId = rawRepo.startsWith('id:') ? rawRepo.slice(3) : rawRepo
          const baseRef =
            typeof p.baseRef === 'string'
              ? p.baseRef
              : typeof p.baseBranch === 'string'
                ? p.baseBranch
                : undefined
          const wsName = String(p.name ?? 'workspace')
          const catalog = await this.ensureMultiRepoCatalogLoaded()

          const explicitMemberIds = Array.isArray(p.memberRepoIds)
            ? p.memberRepoIds.map(String).filter(Boolean)
            : Array.isArray(p.memberProjectIds)
              ? p.memberProjectIds.map(String).filter(Boolean)
              : []
          const catalogMembers = catalog.projectsById[projectId]?.members ?? []
          const catalogMemberIds = catalogMembers
            .map((m) => (typeof m.repoId === 'string' ? m.repoId.trim() : ''))
            .filter((id) => id.length > 0 && id !== projectId)
          const effectiveMemberIds = Array.from(
            new Set(
              (explicitMemberIds.length > 0 ? explicitMemberIds : catalogMemberIds).filter(
                (id) => id !== projectId
              )
            )
          )

          if (effectiveMemberIds.length > 0) {
            const createdMulti = (await this.transport.call('workspace.createMultiRepo', {
              anchorProjectId: projectId,
              name: wsName,
              ...(typeof p.branch === 'string' ? { branch: p.branch } : {}),
              ...(baseRef ? { baseRef } : {}),
              memberProjectIds: effectiveMemberIds
            })) as {
              anchorWorkspace: RawWorkspace
              companionWorkspaces?: RawWorkspace[]
              failedMembers?: Array<{ projectId: string; error: string }>
            }
            const anchorWs = createdMulti.anchorWorkspace
            const anchorWt = mapWorkspaceToWorktree(anchorWs)
            const anchorWtId = String(anchorWt.id ?? anchorWs.id)
            const companions = Array.isArray(createdMulti.companionWorkspaces)
              ? createdMulti.companionWorkspaces
              : []
            const now = Date.now()
            for (const comp of companions) {
              const compWt = mapWorkspaceToWorktree(comp)
              const compWtId = String(compWt.id ?? comp.id)
              catalog.worktreeLineage[compWtId] = {
                worktreeId: compWtId,
                worktreeInstanceId: comp.id,
                parentWorktreeId: anchorWtId,
                parentWorktreeInstanceId: anchorWs.id,
                origin: 'manual',
                capture: { source: 'manual-action', confidence: 'explicit' },
                createdAt: now
              }
              catalog.workspaceLineage[compWtId] = {
                childWorkspaceKey: compWtId as WorkspaceLineage['childWorkspaceKey'],
                childInstanceId: comp.id,
                parentWorkspaceKey: anchorWtId as WorkspaceLineage['parentWorkspaceKey'],
                parentInstanceId: anchorWs.id,
                origin: 'manual',
                capture: { source: 'manual-action', confidence: 'explicit' },
                createdAt: now
              }
            }
            if (companions.length > 0) {
              await this.persistMultiRepoCatalog()
            }
            this.workspaceIndexCache = null
            await this.refreshWorkspaceIndex(true)
            return ok({
              worktree: anchorWt,
              companionWorktrees: companions.map(mapWorkspaceToWorktree),
              failedMembers: createdMulti.failedMembers ?? []
            })
          }

          const created = (await this.transport.call('workspace.create', {
            projectId,
            name: wsName,
            ...(baseRef ? { baseRef } : {}),
            ...(typeof p.branch === 'string' ? { branch: p.branch } : {}),
            ...(typeof p.parentWorkspaceId === 'string'
              ? { parentWorkspaceId: p.parentWorkspaceId }
              : {})
          })) as { workspace?: RawWorkspace } & RawWorkspace
          const ws = created.workspace ?? created
          const wt = mapWorkspaceToWorktree(ws)
          const parentRef =
            typeof p.parentWorkspace === 'string' && p.parentWorkspace.trim()
              ? p.parentWorkspace.trim()
              : typeof p.parentWorkspaceId === 'string' && p.parentWorkspaceId.trim()
                ? p.parentWorkspaceId.trim()
                : ''
          if (parentRef) {
            const wtId = String(wt.id ?? ws.id)
            const now = Date.now()
            catalog.worktreeLineage[wtId] = {
              worktreeId: wtId,
              worktreeInstanceId: ws.id,
              parentWorktreeId: parentRef,
              parentWorktreeInstanceId: parentRef,
              origin: 'manual',
              capture: { source: 'manual-action', confidence: 'explicit' },
              createdAt: now
            }
            catalog.workspaceLineage[wtId] = {
              childWorkspaceKey: wtId as WorkspaceLineage['childWorkspaceKey'],
              childInstanceId: ws.id,
              parentWorkspaceKey: parentRef as WorkspaceLineage['parentWorkspaceKey'],
              parentInstanceId: parentRef,
              origin: 'manual',
              capture: { source: 'manual-action', confidence: 'explicit' },
              createdAt: now
            }
            await this.persistMultiRepoCatalog()
          }
          this.workspaceIndexCache = null
          await this.refreshWorkspaceIndex(true)
          return ok({ worktree: wt })
        }

        case 'worktree.listDeleted': {
          try {
            const deleted = await this.transport.call<Array<Record<string, unknown>>>(
              'workspace.listDeleted',
              {}
            )
            const items = (Array.isArray(deleted) ? deleted : []).map((raw) =>
              mapDeletedWorkspaceRecord(raw)
            )
            return ok({ worktrees: items, deletedWorkspaces: items })
          } catch (e) {
            return err('workspace_list_deleted_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'worktree.restoreDeleted': {
          const wsId =
            String(p.workspaceId ?? p.id ?? p.harpiaWorkspaceId ?? '').trim() ||
            this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (!wsId) {
            return err('invalid_params', 'workspaceId is required')
          }
          try {
            const res = (await this.transport.call('workspace.restore', {
              id: wsId
            })) as RawWorkspace | null
            this.invalidateWorkspaceIndex()
            await this.refreshWorkspaceIndex(true)
            return ok({
              restored: true,
              ...(res && typeof res === 'object' ? { worktree: mapWorkspaceToWorktree(res) } : {})
            })
          } catch (e) {
            return err('workspace_restore_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'worktree.purgeDeleted': {
          const wsId =
            String(p.workspaceId ?? p.id ?? p.harpiaWorkspaceId ?? '').trim() ||
            this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (!wsId) {
            return err('invalid_params', 'workspaceId is required')
          }
          try {
            const res = (await this.transport.call('workspace.purgeDeleted', {
              workspaceId: wsId
            })) as { purged?: boolean } | null
            this.invalidateWorkspaceIndex()
            await this.refreshWorkspaceIndex(true)
            return ok({ purged: Boolean(res?.purged) })
          } catch (e) {
            return err('workspace_purge_deleted_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'worktree.purgeAllDeleted': {
          try {
            const res = (await this.transport.call('workspace.purgeAllDeleted', {})) as {
              purgedCount?: number
            } | null
            this.invalidateWorkspaceIndex()
            await this.refreshWorkspaceIndex(true)
            return ok({ purgedCount: Number(res?.purgedCount ?? 0) })
          } catch (e) {
            return err(
              'workspace_purge_all_deleted_failed',
              e instanceof Error ? e.message : String(e)
            )
          }
        }

        case 'worktree.setDeletedRetention': {
          const limit = Number(p.limit ?? p.maxKeep ?? Number.NaN)
          if (!Number.isFinite(limit) || limit < 0) {
            return err('invalid_params', 'limit must be a non-negative integer')
          }
          try {
            const res = (await this.transport.call('workspace.setDeletedRetention', {
              limit: Math.floor(limit)
            })) as { limit?: number; prunedCount?: number } | null
            return ok({
              limit: Number(res?.limit ?? Math.floor(limit)),
              prunedCount: Number(res?.prunedCount ?? 0)
            })
          } catch (e) {
            return err(
              'workspace_set_deleted_retention_failed',
              e instanceof Error ? e.message : String(e)
            )
          }
        }

        case 'worktree.archive': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.id)
          if (wsId) {
            await this.transport.call('workspace.archive', { id: wsId })
            this.workspaceIndexCache = null
            await this.refreshWorkspaceIndex(true)
          }
          return ok({ archived: true })
        }

        case 'worktree.restore': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.id)
          if (wsId) {
            await this.transport.call('workspace.restore', { id: wsId })
            this.workspaceIndexCache = null
            await this.refreshWorkspaceIndex(true)
          }
          return ok({ restored: true })
        }

        case 'worktree.rm':
        case 'worktree.remove': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.id)
          if (wsId) {
            const rpc = p.archive === true ? 'workspace.archive' : 'workspace.deletePermanent'
            await this.transport.call(rpc, {
              id: wsId,
              ...(typeof p.force === 'boolean' ? { force: p.force } : {})
            })
            this.workspaceIndexGen += 1
            this.workspaceIndexCache = null
            this.refreshWorkspaceIndexPromise = null
            await this.refreshWorkspaceIndex(true)
          }
          return ok({ removed: true })
        }

        case 'worktree.sleep': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (wsId) {
            await this.transport.call('workspace.sleep', { id: wsId, sleeping: true })
            this.workspaceIndexGen += 1
            this.workspaceIndexCache = null
            this.refreshWorkspaceIndexPromise = null
          }
          return ok({ outcome: 'slept' })
        }

        case 'worktree.wake': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (wsId) {
            await this.transport.call('workspace.sleep', { id: wsId, sleeping: false })
            this.workspaceIndexGen += 1
            this.workspaceIndexCache = null
            this.refreshWorkspaceIndexPromise = null
          }
          return ok({ outcome: 'awake' })
        }

        case 'terminal.list': {
          const res = (await this.transport.call('terminal.list', {})) as
            | { sessions?: Array<Record<string, unknown>>; terminals?: Array<Record<string, unknown>> }
            | Array<Record<string, unknown>>
          const list = Array.isArray(res) ? res : (res?.terminals ?? res?.sessions ?? [])
          for (const item of list) {
            const uuid = String(item.id ?? '')
            const pty = String(item.ptyId ?? item.id ?? '')
            const channelId = Number(item.ptyId ?? 0)
            if (uuid && pty) this.terminalUuidById.set(pty, uuid)
            if (uuid && channelId > 0) {
              this.terminalChannelById.set(uuid, channelId)
              this.terminalChannelById.set(pty, channelId)
            }
          }
          return ok({ terminals: list })
        }

        case 'terminal.create': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.cwd)
          const wsObj = wsId ? this.workspaceById.get(wsId) : undefined
          const res = (await this.transport.call('terminal.create', {
            workspaceId: wsId,
            cwd: typeof p.cwd === 'string' ? p.cwd : wsObj?.path,
            ...(typeof p.shell === 'string' && p.shell ? { shell: p.shell } : {}),
            ...(Array.isArray(p.args) ? { args: p.args.map(String) } : {}),
            ...(typeof p.title === 'string' && p.title ? { title: p.title } : {}),
            cols: typeof p.cols === 'number' ? p.cols : 120,
            rows: typeof p.rows === 'number' ? p.rows : 32
          })) as Record<string, unknown>
          const uuid = String(res.id ?? '')
          const ptyId = String(res.ptyId ?? res.id ?? '')
          const handle = uuid || ptyId
          const channelId = Number(res.ptyId ?? 0)
          if (uuid && ptyId) {
            this.terminalUuidById.set(ptyId, uuid)
            this.terminalUuidById.set(handle, uuid)
          }
          if (channelId > 0) {
            if (uuid) this.terminalChannelById.set(uuid, channelId)
            if (ptyId) this.terminalChannelById.set(ptyId, channelId)
            if (handle) this.terminalChannelById.set(handle, channelId)
          }
          const worktreeId = wsObj
            ? `${wsObj.projectId}::${wsObj.path}`
            : String(p.worktreeId ?? wsId ?? '')
          const terminalObj = {
            ...res,
            handle,
            ptyId: ptyId || null,
            worktreeId,
            title:
              typeof res.title === 'string'
                ? res.title
                : typeof p.title === 'string'
                  ? p.title
                  : null
          }
          return ok({ terminal: terminalObj, handle, ptyId })
        }

        case 'terminal.multiplex': {
          return ok({ type: 'ready' })
        }

        case 'terminal.send':
        case 'terminal.write': {
          const handle = String(p.terminal ?? p.handle ?? p.ptyId ?? p.id ?? '')
          const id = this.resolveTerminalUuid(handle)
          const data = String(p.text ?? p.data ?? '')
          if (p.viewport && typeof p.viewport === 'object' && id) {
            const vp = p.viewport as Record<string, unknown>
            const cols = Number(vp.cols ?? 0)
            const rows = Number(vp.rows ?? 0)
            if (cols > 0 && rows > 0) {
              void this.transport.call('terminal.resize', { id, cols, rows }).catch(() => {})
            }
          }
          await this.transport.call('terminal.write', { id, data })
          return ok({
            ok: true,
            send: {
              handle: handle || id,
              accepted: true,
              bytesWritten: new TextEncoder().encode(data).byteLength
            }
          })
        }

        case 'terminal.resize':
        case 'terminal.updateViewport': {
          const id = this.resolveTerminalUuid(p.terminal ?? p.handle ?? p.ptyId ?? p.id)
          const vp =
            p.viewport && typeof p.viewport === 'object'
              ? (p.viewport as Record<string, unknown>)
              : p
          const cols = Number(vp.cols ?? 120)
          const rows = Number(vp.rows ?? 32)
          if (id && cols > 0 && rows > 0) {
            await this.transport.call('terminal.resize', { id, cols, rows })
          }
          return ok({ ok: true })
        }

        case 'terminal.wait': {
          const id = this.resolveTerminalUuid(p.terminal ?? p.handle ?? p.ptyId ?? p.id)
          if (!id) {
            return ok({ matched: false, timedOut: false, exited: false, exitCode: null, tail: '' })
          }
          const res = await this.transport.call('terminal.wait', {
            id,
            ...(typeof p.pattern === 'string' ? { pattern: p.pattern } : {}),
            ...(typeof p.waitForExit === 'boolean' ? { waitForExit: p.waitForExit } : {}),
            ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {})
          })
          return ok(res)
        }

        case 'terminal.close':
        case 'terminal.kill': {
          const id = this.resolveTerminalUuid(p.terminal ?? p.handle ?? p.ptyId ?? p.id)
          await this.transport.call('terminal.kill', { id })
          return ok({ ok: true })
        }

        case 'files.readDir':
        case 'fs.readDir': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath ?? p.path)
          const wsObj = wsId ? this.workspaceById.get(wsId) : undefined
          const rel = typeof p.relativePath === 'string' ? p.relativePath : ''
          const res = (await this.transport.call('file.listDir', {
            workspaceId: wsId ?? '',
            relativePath: rel
          })) as { entries?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
          const basePath = wsObj?.path ?? ''
          const rawEntries = Array.isArray(res) ? res : (res?.entries ?? [])
          const entries = rawEntries.map((entry) => {
            const name = String(entry.name ?? '')
            const entryRel = rel ? `${rel}/${name}` : name
            return {
              name,
              path: basePath ? joinWorkspacePath(basePath, entryRel) : entryRel,
              isDirectory: Boolean(entry.isDir ?? entry.isDirectory),
              isSymlink: Boolean(entry.isSymlink),
              size: Number(entry.sizeBytes ?? entry.size ?? 0)
            }
          })
          return ok(entries)
        }

        case 'files.readFile':
        case 'files.read':
        case 'fs.readFile': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const res = (await this.transport.call('file.read', {
            workspaceId: wsId ?? '',
            relativePath
          })) as Record<string, unknown>
          if (res?.isBinary === true) {
            return err('binary_file', 'binary_file')
          }
          const content = String(res?.content ?? '')
          const byteLength = Number(
            res?.sizeBytes ?? res?.size ?? new TextEncoder().encode(content).byteLength
          )
          return ok({
            worktree: String(p.worktree ?? wsId ?? ''),
            relativePath,
            content,
            isBinary: false,
            truncated: Boolean(res?.truncated),
            byteLength,
            size: byteLength,
            ...(typeof res?.sha256 === 'string' ? { sha256: res.sha256 } : {})
          })
        }

        case 'files.readPreview': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const res = (await this.transport.call('file.readPreview', {
            workspaceId: wsId ?? '',
            relativePath,
            ...(typeof p.maxBytes === 'number' ? { maxBytes: p.maxBytes } : {})
          })) as Record<string, unknown>
          const base64 = String(res?.base64 ?? '')
          const isBinary = Boolean(res?.isBinary)
          const isImage = Boolean(res?.isImage)
          const mimeType = typeof res?.mimeType === 'string' ? res.mimeType : undefined
          const sizeBytes = Number(res?.sizeBytes ?? 0)
          const content =
            isBinary || isImage
              ? base64
              : typeof res?.content === 'string'
                ? res.content
                : decodeBase64ToUtf8Safe(base64)
          return ok({
            content,
            base64,
            mimeType,
            isImage,
            isBinary,
            sizeBytes
          })
        }

        case 'files.readChunk': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const offset = Math.max(0, Number(p.offset ?? 0))
          const length = typeof p.length === 'number' && p.length > 0 ? p.length : 65536
          const res = (await this.transport.call('file.readChunk', {
            workspaceId: wsId ?? '',
            relativePath,
            offset,
            length
          })) as Record<string, unknown>
          const base64 = String(res?.base64 ?? res?.contentBase64 ?? '')
          return ok({
            base64,
            contentBase64: base64,
            offset: Number(res?.offset ?? offset),
            bytesRead: Number(res?.bytesRead ?? 0),
            totalSize: Number(res?.totalSize ?? 0),
            eof: Boolean(res?.eof ?? true),
            ...(typeof res?.sha256 === 'string' ? { sha256: res.sha256 } : {}),
            ...(typeof res?.mtimeMs === 'number' ? { mtimeMs: res.mtimeMs } : {})
          })
        }

        case 'files.stat': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const res = (await this.transport.call('file.stat', {
            workspaceId: wsId ?? '',
            relativePath
          })) as Record<string, unknown>
          if (res?.exists === false) {
            return err('ENOENT', `No such file or directory: ${relativePath}`)
          }
          return ok({
            size: Number(res?.sizeBytes ?? res?.size ?? 0),
            isDirectory: Boolean(res?.isDir ?? res?.isDirectory),
            mtime: Number(res?.modifiedMs ?? res?.mtime ?? 0)
          })
        }

        case 'files.writeIfUnchanged': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const content = String(p.content ?? '')
          const diskPrecondition =
            p.diskPrecondition && typeof p.diskPrecondition === 'object'
              ? (p.diskPrecondition as FileWriteDiskPrecondition)
              : undefined
          const result = await writeFileWithDiskPrecondition(
            this.transport,
            wsId ?? '',
            relativePath,
            content,
            diskPrecondition,
            typeof p.expectedSha256 === 'string' ? p.expectedSha256 : undefined
          )
          return ok(result)
        }

        case 'files.createFile': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const stat = (await this.transport
            .call('file.stat', { workspaceId: wsId ?? '', relativePath })
            .catch(() => null)) as Record<string, unknown> | null
          if (stat !== null && typeof stat === 'object' && stat.exists === true) {
            return err('EEXIST', `File already exists: ${relativePath}`)
          }
          await this.transport.call('file.write', {
            workspaceId: wsId ?? '',
            relativePath,
            content: String(p.content ?? '')
          })
          return ok({ ok: true })
        }

        case 'files.writeFile':
        case 'files.write':
        case 'fs.writeFile': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.write', {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? ''),
            content: String(p.content ?? ''),
            ...(typeof p.expectedSha256 === 'string' ? { expectedSha256: p.expectedSha256 } : {})
          })
          return ok({ ok: true })
        }

        case 'files.createDir': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.mkdir', {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? '')
          })
          return ok({ ok: true })
        }

        case 'files.rename': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.rename', {
            workspaceId: wsId ?? '',
            fromRelativePath: String(p.oldRelativePath ?? p.fromRelativePath ?? p.oldPath ?? ''),
            toRelativePath: String(p.newRelativePath ?? p.toRelativePath ?? p.newPath ?? '')
          })
          return ok({ ok: true })
        }

        case 'files.copy': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.copy', {
            workspaceId: wsId ?? '',
            fromRelativePath: String(
              p.sourceRelativePath ?? p.fromRelativePath ?? p.sourcePath ?? ''
            ),
            toRelativePath: String(
              p.destinationRelativePath ?? p.toRelativePath ?? p.destPath ?? ''
            )
          })
          return ok({ ok: true })
        }

        case 'files.delete': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.delete', {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? '')
          })
          return ok({ ok: true })
        }

        case 'hostedReview.forBranch':
          return ok({ review: null, readOutcome: 'none' })

        case 'session.tabs.createTerminal': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          const wsObj = wsId ? this.workspaceById.get(wsId) : undefined
          const spawned = (await this.transport.call('terminal.create', {
            workspaceId: wsId,
            cwd: wsObj?.path,
            cols: 120,
            rows: 32
          })) as Record<string, unknown>
          const uuid = String(spawned.id ?? `pty-${Date.now()}`)
          const ptyId = String(spawned.ptyId ?? uuid)
          this.terminalUuidById.set(ptyId, uuid)
          const tabId = `tab-${ptyId}`
          const worktreeId = wsObj ? `${wsObj.projectId}::${wsObj.path}` : String(p.worktreeId ?? '')
          const tab: Record<string, unknown> = {
            id: tabId,
            type: 'terminal',
            parentTabId: tabId,
            leafId: `leaf-${ptyId}`,
            status: 'ready',
            ptyId,
            worktreeId,
            title: typeof p.title === 'string' ? p.title : 'Terminal',
            customTitle: null,
            color: null,
            sortOrder: this.openTabs.size,
            createdAt: Date.now(),
            terminal: spawned
          }
          this.openTabs.set(tabId, tab)
          if (worktreeId) {
            this.activeTabIdByWorktree.set(worktreeId, tabId)
          }
          this.bumpSessionTabsVersion(worktreeId || undefined)
          return ok({
            tab,
            ptyId,
            terminal: spawned,
            version: this.tabSnapshotVersion,
            publicationEpoch: 'harpia-epoch-1',
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'preflight.check': {
          const cliProfiles = await this.transport
            .call<Array<Record<string, unknown>> | { profiles?: Array<Record<string, unknown>> }>(
              'vault.cli.list',
              {}
            )
            .catch(() => [] as Array<Record<string, unknown>>)
          const profilesList = Array.isArray(cliProfiles)
            ? cliProfiles
            : Array.isArray(cliProfiles?.profiles)
              ? cliProfiles.profiles
              : []
          const hasGhProfile = profilesList.some(
            (prof) =>
              String(prof.provider ?? '').toLowerCase() === 'gh' ||
              String(prof.provider ?? '').toLowerCase() === 'github'
          )
          return ok({
            git: { installed: true, version: '2.45.0' },
            gh: { installed: hasGhProfile, authenticated: hasGhProfile },
            glab: { installed: false, authenticated: false },
            bitbucket: { configured: false, authenticated: false, account: null },
            azureDevOps: {
              configured: false,
              authenticated: false,
              account: null,
              baseUrl: null,
              tokenConfigured: false
            },
            gitea: {
              configured: false,
              authenticated: false,
              account: null,
              baseUrl: null,
              tokenConfigured: false
            }
          })
        }

        case 'preflight.detectAgents':
        case 'preflight.detectRemoteAgents': {
          const agents = await this.agentSessions.getInstalledAgentIds()
          return ok(agents)
        }

        case 'preflight.refreshAgents': {
          this.invalidateCache('agent.catalog', 'agent.installed')
          this.agentSessions.invalidateCatalogCache()
          const agents = await this.agentSessions.getInstalledAgentIds(true)
          return ok({
            agents,
            addedPathSegments: [],
            shellHydrationOk: true,
            pathSource: 'shell_hydration',
            pathFailureReason: null
          })
        }

        case 'git.status': {
          const wsId = this.resolveWorkspaceId(p.worktreePath ?? p.worktree ?? p.path ?? p.worktreeId)
          if (!wsId) {
            return ok({
              files: [],
              entries: [],
              branch: 'main',
              ahead: 0,
              behind: 0,
              upstreamStatus: { hasUpstream: false, ahead: 0, behind: 0 },
              conflictOperation: 'unknown',
              isClean: true
            })
          }
          const [rawChanged, liveStatus, upstream] = await Promise.all([
            this.transport
              .call('git.changedFiles', { id: wsId })
              .catch(() => []) as Promise<
              { files?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
            >,
            this.transport
              .call('workspace.gitStatus', { id: wsId })
              .catch(() => null) as Promise<Record<string, unknown> | null>,
            this.transport
              .call('git.upstreamStatus', { workspaceId: wsId })
              .catch(() => null) as Promise<Record<string, unknown> | null>
          ])
          const list = Array.isArray(rawChanged) ? rawChanged : (rawChanged?.files ?? [])
          const mapCode = (ch: string | undefined): string => {
            switch ((ch ?? '').toUpperCase()) {
              case 'A':
                return 'added'
              case 'D':
                return 'deleted'
              case 'R':
                return 'renamed'
              case 'C':
                return 'copied'
              case '?':
                return 'untracked'
              default:
                return 'modified'
            }
          }
          const entries: Array<Record<string, unknown>> = []
          for (const f of list) {
            const path = String(f.relativePath ?? f.path ?? '')
            if (!path) continue
            const rawStatus = String(f.status ?? 'M')
            const isXy = rawStatus.length === 2
            const stagedStatus = isXy ? mapCode(rawStatus[0]) : mapCode(rawStatus[0])
            const unstagedStatus = isXy ? mapCode(rawStatus[1]) : mapCode(rawStatus[0])
            const oldPath = typeof f.oldPath === 'string' && f.oldPath ? f.oldPath : undefined
            const conflictFields =
              f.conflicted === true
                ? { conflictKind: 'both_modified', conflictStatus: 'unresolved' }
                : {}
            const extraFields = {
              ...(oldPath ? { oldPath } : {}),
              ...conflictFields
            }
            if (f.staged === true) {
              entries.push({ path, area: 'staged', status: stagedStatus, ...extraFields })
            }
            if (f.untracked === true) {
              entries.push({ path, area: 'untracked', status: 'untracked' })
            } else if (f.unstaged === true || f.staged !== true) {
              entries.push({ path, area: 'unstaged', status: unstagedStatus, ...extraFields })
            }
          }
          const wsObj = this.workspaceById.get(wsId)
          const liveBranch =
            typeof liveStatus?.branch === 'string' && liveStatus.branch.trim()
              ? liveStatus.branch.trim()
              : null
          const branch = liveBranch ?? wsObj?.branch ?? 'main'
          const ahead = Number(liveStatus?.ahead ?? upstream?.ahead ?? 0)
          const behind = Number(liveStatus?.behind ?? upstream?.behind ?? 0)
          const upstreamName =
            typeof upstream?.upstream === 'string' && upstream.upstream
              ? upstream.upstream
              : typeof upstream?.upstreamName === 'string' && upstream.upstreamName
                ? upstream.upstreamName
                : undefined
          const hasUpstream = Boolean(upstream?.hasUpstream ?? upstreamName)
          return ok({
            branch,
            ahead,
            behind,
            upstreamStatus: {
              hasUpstream,
              ...(upstreamName ? { upstreamName } : {}),
              ahead,
              behind
            },
            conflictOperation: 'unknown',
            files: entries,
            entries,
            isClean: entries.length === 0
          })
        }

        case 'git.diff': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath ?? p.path)
          const relPath = typeof p.filePath === 'string' ? p.filePath : typeof p.path === 'string' ? p.path : undefined
          const origPath = typeof p.oldPath === 'string' && p.oldPath ? p.oldPath : relPath
          if (!wsId || !relPath) {
            return ok({
              kind: 'text',
              originalContent: '',
              modifiedContent: '',
              originalIsBinary: false,
              modifiedIsBinary: false
            })
          }
          const isStaged = Boolean(p.staged)
          const origRev = isStaged || p.compareAgainstHead ? 'HEAD' : ':0'
          const [origBlob, modRes] = await Promise.all([
            this.transport
              .call('git.readBlob', {
                workspaceId: wsId,
                relativePath: origPath,
                rev: origRev
              })
              .catch(() => ({ content: '', isBinary: false, exists: false })) as Promise<
              Record<string, unknown>
            >,
            isStaged
              ? (this.transport
                  .call('git.readBlob', {
                    workspaceId: wsId,
                    relativePath: relPath,
                    rev: ':0'
                  })
                  .catch(() => ({ content: '', isBinary: false, exists: false })) as Promise<
                  Record<string, unknown>
                >)
              : (this.transport
                  .call('file.read', { workspaceId: wsId, relativePath: relPath })
                  .catch(() => ({ content: '', isBinary: false })) as Promise<
                  Record<string, unknown>
                >)
          ])
          return ok({
            kind: Boolean(origBlob?.isBinary) || Boolean(modRes?.isBinary) ? 'binary' : 'text',
            originalContent: String(origBlob?.content ?? ''),
            modifiedContent: String(modRes?.content ?? ''),
            originalIsBinary: Boolean(origBlob?.isBinary),
            modifiedIsBinary: Boolean(modRes?.isBinary)
          })
        }

        case 'git.stage': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          const filePath = String(p.filePath ?? p.path ?? '')
          if (wsId && filePath) {
            await this.transport.call('git.stage', {
              workspaceId: wsId,
              paths: [filePath],
              unstage: false
            })
          }
          return ok({ ok: true })
        }

        case 'git.unstage': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          const filePath = String(p.filePath ?? p.path ?? '')
          if (wsId && filePath) {
            await this.transport.call('git.stage', {
              workspaceId: wsId,
              paths: [filePath],
              unstage: true
            })
          }
          return ok({ ok: true })
        }

        case 'git.bulkStage': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          let paths = Array.isArray(p.filePaths) ? p.filePaths.map(String).filter(Boolean) : []
          if (wsId) {
            if (paths.length === 0 && p.scope === 'tracked') {
              const raw = (await this.transport
                .call('git.changedFiles', { id: wsId })
                .catch(() => [])) as Array<Record<string, unknown>>
              paths = (Array.isArray(raw) ? raw : [])
                .filter((f) => f.untracked !== true)
                .map((f) => String(f.relativePath ?? ''))
                .filter(Boolean)
            }
            const toStage = paths.length > 0 ? paths : p.scope === 'tracked' ? [] : ['.']
            if (toStage.length > 0) {
              await this.transport.call('git.stage', {
                workspaceId: wsId,
                paths: toStage,
                unstage: false
              })
            }
          }
          return ok(typeof p.scope === 'string' ? { ok: true, stagedScope: p.scope } : { ok: true })
        }

        case 'git.bulkUnstage': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          const paths = Array.isArray(p.filePaths) ? p.filePaths.map(String) : ['.']
          if (wsId) {
            await this.transport.call('git.stage', {
              workspaceId: wsId,
              paths: paths.length > 0 ? paths : ['.'],
              unstage: true
            })
          }
          return ok({ ok: true })
        }

        case 'git.discard': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          const relativePath = String(p.filePath ?? p.path ?? '')
          if (wsId && relativePath) {
            await this.transport.call('git.discard', {
              workspaceId: wsId,
              relativePath
            })
          }
          return ok({ ok: true })
        }

        case 'git.commit': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          if (!wsId) return ok({ success: false, error: 'Workspace not found' })
          try {
            const hash = await this.transport.call('git.commit', {
              workspaceId: wsId,
              message: String(p.message ?? ''),
              amend: Boolean(p.amend)
            })
            return ok({ success: true, hash: String(hash ?? '') })
          } catch (commitErr) {
            return ok({
              success: false,
              error: commitErr instanceof Error ? commitErr.message : String(commitErr)
            })
          }
        }

        case 'settings.getAgentLaunch': {
          const defaults = {
            defaultTuiAgent: 'claude',
            disabledTuiAgents: [] as string[],
            agentDefaultArgs: {} as Record<string, unknown>,
            agentChoices: {
              defaults: {
                claude: 'chat',
                codex: 'chat',
                antigravity: 'chat',
                copilot: 'chat',
                gemini: 'chat'
              },
              userArgs: {} as Record<string, unknown>
            },
            agentPermission: {
              default: 'own',
              overrides: {} as Record<string, unknown>,
              userArgs: {} as Record<string, unknown>
            }
          }
          const current = (await this.transport
            .call('settings.get', {})
            .catch(() => ({}))) as Record<string, unknown>
          const entries =
            current && typeof current.entries === 'object' && current.entries !== null
              ? (current.entries as Record<string, unknown>)
              : current
          const saved =
            entries?.agentLaunch && typeof entries.agentLaunch === 'object'
              ? (entries.agentLaunch as Record<string, unknown>)
              : {}
          const savedChoices =
            saved.agentChoices && typeof saved.agentChoices === 'object'
              ? (saved.agentChoices as Record<string, unknown>)
              : {}
          const savedPerm =
            saved.agentPermission && typeof saved.agentPermission === 'object'
              ? (saved.agentPermission as Record<string, unknown>)
              : {}
          const merged = {
            ...defaults,
            ...saved,
            agentDefaultArgs: {
              ...defaults.agentDefaultArgs,
              ...(saved.agentDefaultArgs && typeof saved.agentDefaultArgs === 'object'
                ? (saved.agentDefaultArgs as Record<string, unknown>)
                : {})
            },
            agentChoices: {
              ...defaults.agentChoices,
              ...savedChoices,
              defaults: {
                ...defaults.agentChoices.defaults,
                ...(savedChoices.defaults && typeof savedChoices.defaults === 'object'
                  ? (savedChoices.defaults as Record<string, unknown>)
                  : {})
              },
              userArgs: {
                ...defaults.agentChoices.userArgs,
                ...(savedChoices.userArgs && typeof savedChoices.userArgs === 'object'
                  ? (savedChoices.userArgs as Record<string, unknown>)
                  : {})
              }
            },
            agentPermission: {
              ...defaults.agentPermission,
              ...savedPerm,
              overrides: {
                ...defaults.agentPermission.overrides,
                ...(savedPerm.overrides && typeof savedPerm.overrides === 'object'
                  ? (savedPerm.overrides as Record<string, unknown>)
                  : {})
              },
              userArgs: {
                ...defaults.agentPermission.userArgs,
                ...(savedPerm.userArgs && typeof savedPerm.userArgs === 'object'
                  ? (savedPerm.userArgs as Record<string, unknown>)
                  : {})
              }
            }
          }
          return ok({ settings: merged })
        }

        case 'files.listAll': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath ?? p.path)
          if (!wsId) return ok([])
          const limit =
            typeof p.maxResults === 'number' && p.maxResults > 0
              ? p.maxResults
              : typeof p.limit === 'number' && p.limit > 0
                ? p.limit
                : undefined
          const res = (await this.transport
            .call('file.listAll', {
              workspaceId: wsId,
              ...(typeof p.includeIgnored === 'boolean' ? { includeIgnored: p.includeIgnored } : {}),
              ...(typeof p.followSymlinks === 'boolean' ? { followSymlinks: p.followSymlinks } : {}),
              ...(limit !== undefined ? { limit } : {})
            })
            .catch(() => ({ files: [] }))) as
            | { files?: Array<Record<string, unknown> | string> }
            | Array<Record<string, unknown> | string>
          const rawList = Array.isArray(res) ? res : Array.isArray(res?.files) ? res.files : []
          const excludeList = Array.isArray(p.excludePaths)
            ? p.excludePaths.filter((x): x is string => typeof x === 'string' && x.length > 0)
            : []
          const candidateSet = Array.isArray(p.candidatePaths)
            ? new Set(p.candidatePaths.filter((x): x is string => typeof x === 'string'))
            : null
          const relPaths = rawList
            .map((e) =>
              typeof e === 'string' ? e : String(e?.relativePath ?? e?.name ?? '')
            )
            .map((rel) => rel.replace(/^\/+/, ''))
            .filter((rel) => {
              if (!rel) return false
              if (candidateSet && !candidateSet.has(rel)) return false
              if (
                excludeList.length > 0 &&
                excludeList.some((ex) => rel === ex || rel.startsWith(`${ex}/`))
              ) {
                return false
              }
              return true
            })
          return ok(limit !== undefined ? relPaths.slice(0, limit) : relPaths)
        }

        case 'github.prForBranch':
          return ok(null)

        case 'settings.get': {
          const merged = await this.getSettingsEntriesCached(opts?.force === true)
          return ok({ ...merged, settings: merged })
        }

        case 'settings.set':
        case 'settings.update': {
          const entries =
            typeof p.key === 'string'
              ? [[p.key, p.value] as const]
              : Object.entries(
                  (p.patch && typeof p.patch === 'object' ? (p.patch as Record<string, unknown>) : p)
                )
          await Promise.all(
            entries.map(([key, value]) =>
              this.transport
                .call('settings.set', { key, value })
                .catch(() => {})
            )
          )
          this.invalidateCache('settings.get')
          const latest = await this.call('settings.get', undefined, { force: true })
          const latestRes = latest.ok ? (latest.result as Record<string, unknown>) : {}
          return ok({ ok: true, settings: latestRes.settings ?? latestRes })
        }

        case 'stats.summary': {
          const raw = (await this.transport.call('stats.summary', {})) as Record<string, unknown> | null
          const rec = raw && typeof raw === 'object' ? raw : {}
          const totalPRsCreated = Number(rec.totalPRsCreated ?? rec.totalPrsCreated ?? 0)
          const firstEventAt =
            typeof rec.firstEventAt === 'number'
              ? rec.firstEventAt
              : typeof rec.firstEventAtMs === 'number'
                ? rec.firstEventAtMs
                : null
          return ok({
            ...rec,
            totalAgentsSpawned: Number(rec.totalAgentsSpawned ?? 0),
            totalPRsCreated,
            totalAgentTimeMs: Number(rec.totalAgentTimeMs ?? 0),
            firstEventAt
          })
        }

        case 'nativeChat.readSession': {
          const sessionId = String(p.sessionId ?? '')
          if (!sessionId) {
            return ok({ type: 'snapshot', messages: [], hasMore: false })
          }
          const res = (await this.transport.call('chat.messages', {
            sessionId
          })) as { messages?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
          const rawMessages = Array.isArray(res) ? res : Array.isArray(res?.messages) ? res.messages : []
          const messages = rawMessages.map((m, idx) => {
            if (Array.isArray(m?.blocks)) return m
            const roleRaw = String(m?.role ?? 'assistant').toLowerCase()
            const role =
              roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'system' || roleRaw === 'tool'
                ? roleRaw
                : 'assistant'
            return {
              id: typeof m?.id === 'string' && m.id ? m.id : `msg-${sessionId}-${idx}`,
              role,
              source: 'transcript',
              blocks: [{ type: 'text', text: String(m?.content ?? '') }],
              timestamp: Number(m?.createdAtMs ?? m?.timestamp ?? 0) || null
            }
          })
          return ok({
            type: 'snapshot',
            messages,
            hasMore: false
          })
        }

        case 'nativeChat.sendTurn':
        case 'agent.sendTurn': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.workspaceId ?? p.path) ?? ''
          const res = await this.transport.call('chat.runTurn', {
            sessionId: String(p.sessionId ?? ''),
            workspaceId: wsId,
            prompt: String(p.prompt ?? p.text ?? ''),
            agentId: typeof p.agent === 'string' ? p.agent : 'claude'
          })
          return ok(res)
        }

        case 'aiMemory.getBootstrapSnapshot': {
          return ok(await this.buildAiMemoryBootstrapSnapshot())
        }

        case 'aiMemory.getStatus': {
          const snapshot = await this.buildAiMemoryBootstrapSnapshot()
          return ok(snapshot.status)
        }

        case 'aiMemory.listProjects': {
          const snapshot = await this.buildAiMemoryBootstrapSnapshot()
          return ok(snapshot.projects)
        }

        case 'aiMemory.listPages': {
          const raw = await this.transport
            .call<unknown>('memory.list', {
              ...(typeof p.projectId === 'string' && p.projectId ? { projectId: p.projectId } : {}),
              ...(typeof p.limit === 'number' && p.limit > 0 ? { limit: p.limit } : {})
            })
            .catch(() => [])
          const pages = Array.isArray(raw)
            ? raw
            : raw && typeof raw === 'object' && Array.isArray((raw as { pages?: unknown[] }).pages)
              ? (raw as { pages: unknown[] }).pages
              : []
          return ok(
            pages
              .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
              .map((rec) => mapMemoryRecordToSummary(rec))
          )
        }

        case 'aiMemory.search': {
          const workspace = typeof p.workspace === 'string' && p.workspace ? p.workspace : 'default'
          const project = typeof p.project === 'string' && p.project ? p.project : 'harpia-studio'
          const raw = await this.transport
            .call<unknown>('memory.search', {
              query: String(p.query ?? ''),
              ...(typeof p.projectId === 'string' && p.projectId ? { projectId: p.projectId } : {}),
              ...(typeof p.limit === 'number' && p.limit > 0 ? { limit: p.limit } : {})
            })
            .catch(() => [])
          const hits = Array.isArray(raw)
            ? raw
            : raw && typeof raw === 'object' && Array.isArray((raw as { hits?: unknown[] }).hits)
              ? (raw as { hits: unknown[] }).hits
              : []
          return ok(
            hits
              .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
              .map((h) => mapMemorySearchHitToUi(h, workspace, project))
          )
        }

        case 'aiMemory.readPage': {
          const slug = stripMemorySlug(String(p.slug ?? p.path ?? 'note')) || 'note'
          const res = (await this.transport
            .call('memory.read', { slug })
            .catch(() => null)) as Record<string, unknown> | null
          if (!res) return ok(null)
          return ok(mapMemoryRecordToDetail(res, slug))
        }

        case 'aiMemory.writePage': {
          const slug = stripMemorySlug(String(p.slug ?? p.path ?? 'note')) || 'note'
          const contentMd = String(p.content ?? p.contentMd ?? '')
          const title = String(p.title ?? slug)
          const res = (await this.transport.call('memory.write', {
            slug,
            title,
            ...(typeof p.projectId === 'string' && p.projectId ? { projectId: p.projectId } : { projectId: null }),
            ...(Array.isArray(p.tags) ? { tags: p.tags.map(String) } : { tags: null }),
            contentMd
          })) as Record<string, unknown> | null
          return ok(
            mapMemoryRecordToDetail(
              res && typeof res === 'object' ? res : { slug, title, contentMd },
              slug
            )
          )
        }

        case 'aiMemory.runMaintenance': {
          const action = typeof p.action === 'string' && p.action ? p.action : 'lint'
          const report = (await this.transport
            .call<Record<string, unknown>>('memory.lint', {})
            .catch(() => ({
              totalPages: 0,
              emptyPages: [],
              duplicateTitles: []
            }))) as Record<string, unknown>
          const totalPages = Number(report?.totalPages ?? 0)
          const emptyCount = Array.isArray(report?.emptyPages) ? report.emptyPages.length : 0
          const dupCount = Array.isArray(report?.duplicateTitles)
            ? report.duplicateTitles.length
            : 0
          const summary = `Checked ${totalPages} pages (${emptyCount} empty, ${dupCount} duplicate titles).`
          return ok({
            ok: true,
            action,
            message: summary,
            output: summary,
            report
          })
        }

        case 'skills.discover':
        case 'skills.list': {
          const rawSkills = await this.getSkillsListCached(opts?.force === true)
          const localBundled = this.readInstalledBundledSkills()
          const skills = rawSkills.map((s, idx) => {
            const dirPath = String(s.path ?? '')
            return {
              id: String(s.id ?? s.name ?? `skill-${idx}`),
              name: String(s.name ?? `skill-${idx}`),
              description: typeof s.description === 'string' ? s.description : null,
              providers: ['claude', 'codex', 'gemini', 'antigravity'],
              sourceKind: typeof s.rootKind === 'string' ? s.rootKind : 'home',
              sourceLabel: 'Harpia Skills',
              rootPath: dirPath,
              directoryPath: dirPath,
              skillFilePath: dirPath ? `${dirPath.replace(/\/$/, '')}/SKILL.md` : '',
              installed: true,
              updatedAt: null
            }
          })
          const seen = new Set(skills.map((s) => s.name))
          for (const name of localBundled) {
            if (!seen.has(name)) {
              const dirPath = `~/.harpia/skills/${name}`
              skills.push({
                id: `bundled-${name}`,
                name,
                description: `Bundled Harpia ${name} skill`,
                providers: ['claude', 'codex', 'gemini', 'antigravity'],
                sourceKind: 'home',
                sourceLabel: 'Harpia Bundled Skills',
                rootPath: '~/.harpia/skills',
                directoryPath: dirPath,
                skillFilePath: `${dirPath}/SKILL.md`,
                installed: true,
                updatedAt: null
              })
            }
          }
          return ok({
            skills,
            sources: [
              {
                kind: 'home',
                label: 'Harpia Skills',
                path: '~/.harpia/skills',
                providers: ['claude', 'codex', 'gemini', 'antigravity']
              }
            ],
            scannedAt: Date.now()
          })
        }

        case 'automation.list':
        case 'automations.list': {
          const res = await this.transport
            .call<unknown>('automation.list', {})
            .catch(() => [])
          const selector =
            p.selector && typeof p.selector === 'object'
              ? (p.selector as Record<string, unknown>)
              : null
          return ok(
            buildAutomationListResponse(res, selector, (wsId) => {
              const hit = this.workspaceById.get(wsId)
              return hit ? (hit as unknown as Record<string, unknown>) : undefined
            })
          )
        }

        case 'automation.runs': {
          const automationId = String(p.automationId ?? p.id ?? '')
          const res = (await this.transport
            .call('automation.runs', { automationId })
            .catch(() => [])) as { runs?: unknown[] } | unknown[]
          const rawRuns = Array.isArray(res) ? res : (res?.runs ?? [])
          const mapped = rawRuns
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
            .map((r) => mapAutomationRunToUi(r))
          const limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : undefined
          const runs = limit !== undefined ? mapped.slice(0, limit) : mapped
          const runId = typeof p.runId === 'string' && p.runId ? p.runId : null
          const matchingRun = runId ? mapped.find((r) => r.id === runId) ?? null : undefined
          return ok({
            runs,
            nextCursor: null,
            ...(runId ? { run: matchingRun } : {})
          })
        }

        case 'mcpServers.list':
        case 'mcpServers.discover': {
          const res = (await this.transport
            .call('mcp.server.list', {})
            .catch(() => [])) as { servers?: unknown[] } | unknown[]
          return ok({
            servers: Array.isArray(res) ? res : (res?.servers ?? []),
            agentFiles: {},
            agentProblems: []
          })
        }

        case 'mcpServers.add': {
          const res = await this.transport.call('mcp.server.add', p)
          return ok(res)
        }

        case 'plugins.list': {
          const res = (await this.transport
            .call('plugin.list', {})
            .catch(() => [])) as { plugins?: unknown[] } | unknown[]
          return ok({ plugins: Array.isArray(res) ? res : (res?.plugins ?? []) })
        }

        case 'bots.list': {
          const bots = await this.cachedFetch(
            'bots.list',
            3_000,
            async () => {
              const res = (await this.transport
                .call('bot.list', {})
                .catch(() => ({ bots: [] }))) as { bots?: unknown[] } | unknown[]
              return Array.isArray(res) ? res : (res?.bots ?? [])
            },
            opts?.force === true
          )
          return ok({ bots })
        }

        case 'fs.listDir':
        case 'fs.readdir': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath ?? p.path)
          const res = (await this.transport.call('file.listDir', {
            workspaceId: wsId ?? '',
            relativePath: typeof p.relativePath === 'string' ? p.relativePath : ''
          })) as { entries?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
          return ok({ entries: Array.isArray(res) ? res : (res?.entries ?? []) })
        }

        case 'ui.get': {
          const local = this.readUiStateCached()
          if (!this.uiStateHydratedFromHost) {
            try {
              const hostRes = (await this.transport.call('uiState.get', {
                key: 'studio.ui'
              })) as {
                value?: Record<string, unknown> | null
                revision?: number
              } | null
              if (hostRes && typeof hostRes === 'object') {
                if (typeof hostRes.revision === 'number') {
                  this.uiStateRevision = hostRes.revision
                }
                if (hostRes.value && typeof hostRes.value === 'object' && !Array.isArray(hostRes.value)) {
                  this.cachedUiState = { ...local, ...hostRes.value }
                  this.lastSavedUiStateJson = JSON.stringify(this.cachedUiState)
                  this.scheduleUiStatePersist()
                }
                if (typeof hostRes.revision === 'number') {
                  this.lastSavedUiStateRevision = hostRes.revision
                }
                this.uiStateHydratedFromHost = true
              }
            } catch {
              // Fall back to local cached state if host uiState.get is unavailable.
            }
          }
          return ok({ ui: { ...this.readUiStateCached() } })
        }

        case 'ui.set': {
          const prev = this.readUiStateCached()
          const next = { ...prev, ...p }
          const serialized = JSON.stringify(next)
          if (serialized === this.lastSavedUiStateJson) {
            this.cachedUiState = next
            return ok({ ui: { ...next } })
          }
          this.cachedUiState = next
          this.scheduleUiStatePersist()
          await this.flushUiStateSave()
          return ok({ ui: { ...next } })
        }

        case 'host.wsl.isAvailable': {
          const info = (await this.getSystemInfoCached().catch(
            () => ({ os: 'linux' }) as Record<string, unknown>
          )) as Record<string, unknown>
          const isWin = normalizeHostPlatform(info?.os) === 'win32'
          return ok(isWin && Boolean(info?.wslAvailable ?? false))
        }

        case 'host.pwsh.isAvailable': {
          const info = (await this.getSystemInfoCached().catch(
            () => ({ os: 'linux' }) as Record<string, unknown>
          )) as Record<string, unknown>
          const isWin = normalizeHostPlatform(info?.os) === 'win32'
          return ok(
            typeof info?.pwshAvailable === 'boolean' ? info.pwshAvailable : isWin
          )
        }

        case 'host.gitBash.isAvailable': {
          const info = (await this.getSystemInfoCached().catch(
            () => ({ os: 'linux' }) as Record<string, unknown>
          )) as Record<string, unknown>
          const isWin = normalizeHostPlatform(info?.os) === 'win32'
          return ok(
            isWin ? Boolean(info?.gitBashAvailable ?? true) : false
          )
        }

        case 'host.wsl.listDistros': {
          const info = (await this.getSystemInfoCached().catch(
            () => ({}) as Record<string, unknown>
          )) as Record<string, unknown>
          const distros = Array.isArray(info?.wslDistros) ? info.wslDistros.map(String) : []
          return ok(distros)
        }

        case 'skills.install': {
          const name = String(p.name ?? '').trim()
          if (!name) return err('invalid_params', 'Skill name is required')
          const rawFiles =
            p.files && typeof p.files === 'object' && !Array.isArray(p.files)
              ? (p.files as Record<string, unknown>)
              : {}
          const files: Record<string, string> = {}
          for (const [k, v] of Object.entries(rawFiles)) {
            if (typeof v === 'string') files[k] = v
          }
          const expectedTreeSha256 =
            typeof p.expectedTreeSha256 === 'string' && p.expectedTreeSha256.trim()
              ? p.expectedTreeSha256.trim()
              : null
          const res = await this.transport.call('skills.install', {
            name,
            files,
            expectedTreeSha256
          })
          this.invalidateCache('skills.list', 'skills.planBundledOrca')
          return ok(res)
        }

        case 'skills.planBundledOrca': {
          const scope = typeof p.scope === 'string' ? p.scope : 'global'
          const requestedNames = Array.isArray(p.names)
            ? p.names.filter((n): n is string => typeof n === 'string' && n.length > 0)
            : [
                'orchestration',
                'orca-cli',
                'orca-cli-vault',
                'orca-computer-use',
                'orca-emulator',
                'orca-emulator-android',
                'orca-linear',
                'orca-jira',
                'orca-per-workspace-env',
                'orca-plugin-authoring'
              ]
          const cacheKey = `skills.planBundledOrca:${scope}:${requestedNames.join(',')}`
          const planResult = await this.cachedFetch(
            cacheKey,
            5_000,
            async () => {
              const installed = new Set(this.readInstalledBundledSkills())
              const [listed, detectedAgents] = await Promise.all([
                this.getSkillsListCached(opts?.force === true).catch(() => []),
                this.detectSkillInstallProviders()
              ])
              for (const item of listed) {
                if (typeof item?.name === 'string') installed.add(item.name)
              }
              const skills = requestedNames.map((name) => {
                const isInstalled = installed.has(name)
                const skillPath = `~/.harpia/skills/${name}`
                const digest = this.computeFakeSha256Hex(`harpia-skill:${name}:v1`)
                return {
                  name,
                  digest,
                  ops: [
                    {
                      kind: isInstalled ? 'keep' : 'write',
                      path: skillPath,
                      role: 'shared',
                      agents: detectedAgents,
                      observed: isInstalled
                        ? { kind: 'folder', entries: ['SKILL.md:file'], skillDigest: digest }
                        : { kind: 'absent' },
                      content: 'files',
                      cleanup: []
                    }
                  ]
                }
              })
              const planDigest = this.computeFakeSha256Hex(
                JSON.stringify(skills.map((s) => [s.name, s.ops[0]?.kind]))
              )
              return {
                scope,
                homeDirectory: '~',
                skills,
                planDigest
              }
            },
            opts?.force === true
          )
          return ok(planResult)
        }

        case 'skills.executeBundledOrca': {
          const reqObj =
            p.request && typeof p.request === 'object'
              ? (p.request as Record<string, unknown>)
              : p
          const requestedNames = Array.isArray(reqObj.names)
            ? reqObj.names.filter((n): n is string => typeof n === 'string' && n.length > 0)
            : ['orchestration']
          const installed = new Set(this.readInstalledBundledSkills())
          const outcomes: Array<Record<string, unknown>> = []
          for (const name of requestedNames) {
            let installedPath = `~/.harpia/skills/${name}`
            let installError: string | null = null
            try {
              const res = (await this.transport.call('skills.installBuiltin', {
                name
              })) as { path?: string } | null
              if (res && typeof res.path === 'string' && res.path.trim()) {
                installedPath = res.path.trim()
              }
            } catch (e) {
              installError = e instanceof Error ? e.message : String(e)
            }
            if (!installError) {
              installed.add(name)
            }
            outcomes.push({
              name,
              status: installError ? 'error' : 'ran',
              ...(installError ? { error: installError } : {}),
              ops: [
                {
                  path: installedPath,
                  kind: 'write',
                  status: installError ? 'error' : 'done',
                  contentApplied: !installError
                }
              ]
            })
          }
          this.writeInstalledBundledSkills(Array.from(installed))
          this.invalidateCache('skills.list', 'skills.planBundledOrca')
          return ok({
            scope: typeof p.scope === 'string' ? p.scope : 'global',
            skills: outcomes
          })
        }

        case 'skills.autoUpdateBundledOrca': {
          return ok({ updated: [] })
        }

        case 'projectHostSetup.list': {
          const setups = await this.listProjectHostSetups(opts?.force === true)
          return ok({ setups })
        }

        case 'terminal.setViewerColors':
        case 'workspaceCleanup.reportUnsavedEditors': {
          return ok({ ok: true })
        }

        case 'agentSession.restartResumable': {
          return ok({ sessions: [], restarted: 0 })
        }

        case 'bots.access.list': {
          return ok({ grants: [], entries: [] })
        }

        case 'bots.groups.list': {
          return ok({ groups: [] })
        }

        case 'agentActivity.marks': {
          return ok({ marks: [] })
        }

        case 'globalRules.read': {
          const state = await this.buildGlobalRulesState()
          return ok(state)
        }

        case 'globalRules.save': {
          const content = typeof p.content === 'string' ? p.content : ''
          await this.transport.call('rules.sync', {
            content,
            targets: null,
            conflictPolicy: 'backup-and-replace'
          })
          const state = await this.buildGlobalRulesState()
          return ok(state)
        }

        case 'globalRules.link': {
          const targetId = typeof p.targetId === 'string' ? p.targetId.trim() : ''
          const statusNow = await this.transport
            .call<{ content?: string }>('rules.status', {})
            .catch(() =>
              this.transport
                .call<{ content?: string }>('rules.read', {})
                .catch(() => ({ content: '' }))
            )
          const conflictPolicy =
            p.onConflict === 'refuse' ||
            p.onConflict === 'import-and-replace' ||
            p.onConflict === 'backup-and-replace'
              ? p.onConflict
              : 'refuse'
          const syncRes = (await this.transport.call('rules.sync', {
            content: typeof statusNow?.content === 'string' ? statusNow.content : '',
            targets: targetId ? [targetId] : null,
            conflictPolicy
          })) as Record<string, unknown> | null
          const state = await this.buildGlobalRulesState()
          const targetState = Array.isArray(state.targets)
            ? (state.targets as Array<Record<string, unknown>>).find(
                (t) => String(t.id ?? '').toLowerCase() === targetId.toLowerCase()
              )
            : undefined
          const refusedConflict =
            conflictPolicy === 'refuse' &&
            (syncRes?.conflict === true ||
              targetState?.status === 'conflict' ||
              (Array.isArray(syncRes?.conflicts) && syncRes.conflicts.length > 0))
          return ok({
            state,
            ...(refusedConflict ? { conflict: true, outcome: 'conflict' } : {})
          })
        }

        case 'globalRules.unlink': {
          const targetId = typeof p.targetId === 'string' ? p.targetId.trim() : ''
          if (!targetId) {
            return err('invalid_params', 'targetId is required')
          }
          try {
            const diskStatus = (await this.transport.call('rules.unlink', {
              targetId
            })) as Record<string, unknown> | null
            const state = await this.buildGlobalRulesState(diskStatus)
            return ok({ state })
          } catch (e) {
            return err('global_rules_unlink_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'mcpServers.sessions.stale': {
          return ok({ count: 0, restartable: 0, busy: 0, sessions: [] })
        }

        case 'settings.mutateAgentLaunch': {
          const current = (await this.transport
            .call('settings.get', {})
            .catch(() => ({}))) as Record<string, unknown>
          const entries =
            current && typeof current.entries === 'object' && current.entries !== null
              ? (current.entries as Record<string, unknown>)
              : current
          const existing =
            entries?.agentLaunch && typeof entries.agentLaunch === 'object'
              ? (entries.agentLaunch as Record<string, unknown>)
              : {}
          const patch =
            p.patch && typeof p.patch === 'object' ? (p.patch as Record<string, unknown>) : p
          const existingChoices =
            existing.agentChoices && typeof existing.agentChoices === 'object'
              ? (existing.agentChoices as Record<string, unknown>)
              : {}
          const patchChoices =
            patch.agentChoices && typeof patch.agentChoices === 'object'
              ? (patch.agentChoices as Record<string, unknown>)
              : null
          const existingPerm =
            existing.agentPermission && typeof existing.agentPermission === 'object'
              ? (existing.agentPermission as Record<string, unknown>)
              : {}
          const patchPerm =
            patch.agentPermission && typeof patch.agentPermission === 'object'
              ? (patch.agentPermission as Record<string, unknown>)
              : null
          const existingArgs =
            existing.agentDefaultArgs && typeof existing.agentDefaultArgs === 'object'
              ? (existing.agentDefaultArgs as Record<string, unknown>)
              : {}
          const patchArgs =
            patch.agentDefaultArgs && typeof patch.agentDefaultArgs === 'object'
              ? (patch.agentDefaultArgs as Record<string, unknown>)
              : null
          const merged: Record<string, unknown> = {
            ...existing,
            ...patch,
            ...(patchArgs ? { agentDefaultArgs: { ...existingArgs, ...patchArgs } } : {}),
            ...(patchChoices
              ? {
                  agentChoices: {
                    ...existingChoices,
                    ...patchChoices,
                    ...(patchChoices.defaults && typeof patchChoices.defaults === 'object'
                      ? {
                          defaults: {
                            ...(existingChoices.defaults && typeof existingChoices.defaults === 'object'
                              ? (existingChoices.defaults as Record<string, unknown>)
                              : {}),
                            ...(patchChoices.defaults as Record<string, unknown>)
                          }
                        }
                      : {}),
                    ...(patchChoices.userArgs && typeof patchChoices.userArgs === 'object'
                      ? {
                          userArgs: {
                            ...(existingChoices.userArgs && typeof existingChoices.userArgs === 'object'
                              ? (existingChoices.userArgs as Record<string, unknown>)
                              : {}),
                            ...(patchChoices.userArgs as Record<string, unknown>)
                          }
                        }
                      : {})
                  }
                }
              : {}),
            ...(patchPerm
              ? {
                  agentPermission: {
                    ...existingPerm,
                    ...patchPerm,
                    ...(patchPerm.overrides && typeof patchPerm.overrides === 'object'
                      ? {
                          overrides: {
                            ...(existingPerm.overrides && typeof existingPerm.overrides === 'object'
                              ? (existingPerm.overrides as Record<string, unknown>)
                              : {}),
                            ...(patchPerm.overrides as Record<string, unknown>)
                          }
                        }
                      : {}),
                    ...(patchPerm.userArgs && typeof patchPerm.userArgs === 'object'
                      ? {
                          userArgs: {
                            ...(existingPerm.userArgs && typeof existingPerm.userArgs === 'object'
                              ? (existingPerm.userArgs as Record<string, unknown>)
                              : {}),
                            ...(patchPerm.userArgs as Record<string, unknown>)
                          }
                        }
                      : {})
                  }
                }
              : {})
          }
          await this.transport
            .call('settings.set', { key: 'agentLaunch', value: merged })
            .catch(() => {})
          this.invalidateCache('settings.get')
          return ok({ ...merged, settings: merged })
        }

        case 'workspaceCleanup.report':
        case 'workspaceCleanup.preview':
        case 'workspaceCleanup.getCachedScan':
        case 'workspaceCleanup.scan': {
          const res = (await this.transport
            .call('workspace.cleanup', {
              dryRun: true,
              ...(typeof p.maxAgeDays === 'number' ? { maxAgeDays: p.maxAgeDays } : {})
            })
            .catch(() => null)) as Record<string, unknown> | null
          const now = Date.now()
          const reclaimedBytes = Number(res?.reclaimedBytes ?? 0)
          const removedIds = Array.isArray(res?.removedIds) ? res.removedIds.map(String) : []
          const heldIds = Array.isArray(res?.heldIds) ? res.heldIds.map(String) : []
          return ok({
            ...(res ?? {}),
            scannedAt: now,
            scannedAtMs: now,
            candidates: Array.isArray(res?.candidates) ? res.candidates : [],
            errors: Array.isArray(res?.errors) ? res.errors : [],
            removedIds,
            heldIds,
            reclaimedBytes,
            totalReclaimableBytes: reclaimedBytes
          })
        }

        case 'workspaceCleanup.runNow': {
          const res = (await this.transport
            .call('workspace.cleanup', {
              dryRun: false,
              ...(typeof p.maxAgeDays === 'number' ? { maxAgeDays: p.maxAgeDays } : {})
            })
            .catch(() => null)) as Record<string, unknown> | null
          const removedIds = Array.isArray(res?.removedIds) ? res.removedIds.map(String) : []
          const freedBytes = Number(res?.reclaimedBytes ?? res?.freedBytes ?? 0)
          return ok({
            ...(res ?? {}),
            cleaned: removedIds.length,
            freedBytes,
            removedIds
          })
        }

        case 'computer.permissionsStatus':
        case 'computer.permissions': {
          const [capsRaw, info] = await Promise.all([
            this.transport.call('computer.capabilities', {}).catch(() => null),
            this.getSystemInfoCached().catch(() => ({ os: 'linux' }))
          ])
          const caps =
            capsRaw && typeof capsRaw === 'object' ? (capsRaw as Record<string, unknown>) : null
          const platform = normalizeHostPlatform(info?.os)
          const accessibility =
            typeof caps?.accessibility === 'boolean'
              ? caps.accessibility
              : typeof caps?.supported === 'boolean'
                ? caps.supported
                : false
          const screenRecording =
            typeof caps?.screenRecording === 'boolean'
              ? caps.screenRecording
              : typeof caps?.supported === 'boolean'
                ? caps.supported
                : false
          return ok({
            platform,
            accessibility,
            screenRecording,
            capabilities: caps
          })
        }

        case 'wakatime.status':
        case 'wakatime.getStatus': {
          try {
            const raw = await this.transport.call('wakatime.status', {})
            const mapped = mapRustWakaTimeStatus(raw)
            return ok(mapped)
          } catch {
            return ok(buildEmptyWakaTimeStatus())
          }
        }

        case 'wakatime.recordActivity': {
          const project = String(p.project ?? p.projectFolder ?? 'harpia').trim() || 'harpia'
          const entity = String(p.entity ?? 'session').trim() || 'session'
          const source = String(p.source ?? 'relay').trim() || 'relay'
          try {
            await this.transport.call('wakatime.heartbeat.record', { project, entity, source })
            const raw = await this.transport.call('wakatime.status', {}).catch(() => null)
            const mapped = raw ? mapRustWakaTimeStatus(raw) : buildEmptyWakaTimeStatus()
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_record_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.setApiKey': {
          const apiKey = String(p.apiKey ?? p.key ?? '').trim()
          if (!apiKey) return err('invalid_params', 'apiKey is required')
          try {
            const raw = await this.transport.call('wakatime.setApiKey', { apiKey })
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_set_api_key_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.clearApiKey': {
          try {
            const raw = await this.transport.call('wakatime.clearApiKey', {})
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_clear_api_key_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.setOAuthToken': {
          const token = String(p.token ?? p.oauthToken ?? p.accessToken ?? '').trim()
          if (!token) return err('invalid_params', 'token is required')
          try {
            const raw = await this.transport.call('wakatime.setOAuthToken', { token })
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_set_oauth_token_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.clearOAuthToken': {
          try {
            const raw = await this.transport.call('wakatime.clearOAuthToken', {})
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_clear_oauth_token_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.setRelayConfig': {
          try {
            const config = p.config && typeof p.config === 'object' ? p.config : p
            const raw = await this.transport.call('wakatime.setRelayConfig', { config })
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_set_relay_config_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.togglePause': {
          try {
            const raw = await this.transport.call('wakatime.togglePause', {
              ...(typeof p.paused === 'boolean' ? { paused: p.paused } : {})
            })
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_toggle_pause_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.syncOpenProjects': {
          const rawProjects = Array.isArray(p.projects) ? p.projects : []
          const projects = rawProjects
            .map((item) =>
              typeof item === 'string'
                ? item.trim()
                : item && typeof item === 'object'
                  ? String((item as Record<string, unknown>).project ?? '').trim()
                  : ''
            )
            .filter(Boolean)
          try {
            const raw = await this.transport.call('wakatime.syncOpenProjects', { projects })
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err(
              'wakatime_sync_open_projects_failed',
              e instanceof Error ? e.message : String(e)
            )
          }
        }

        case 'wakatime.flush': {
          try {
            const flushRes = (await this.transport.call('wakatime.flush', {})) as Record<string, unknown>
            const statusRaw = await this.transport.call('wakatime.status', {}).catch(() => null)
            const mapped = {
              ...(statusRaw ? mapRustWakaTimeStatus(statusRaw) : buildEmptyWakaTimeStatus()),
              flush: flushRes
            }
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_flush_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.healthCheck': {
          try {
            const raw = await this.transport.call('wakatime.healthCheck', {})
            return ok(mapRustWakaTimeHealthCheck(raw))
          } catch (e) {
            return err('wakatime_health_check_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'wakatime.refreshToday': {
          try {
            const raw = await this.transport.call('wakatime.refreshToday', {})
            const mapped = mapRustWakaTimeStatus(raw)
            this.emitWakaTimeStatus(mapped)
            return ok(mapped)
          } catch (e) {
            return err('wakatime_refresh_today_failed', e instanceof Error ? e.message : String(e))
          }
        }

        case 'pairedServerAsks.servers': {
          return ok({ servers: [] })
        }

        case 'pairedServerAsks.setServerAccess': {
          return ok({ ok: true })
        }

        case 'orcaAccount.status': {
          return ok({ signedIn: false, account: null })
        }

        case 'aiMemory.updateConfig': {
          if (typeof p.activeProviderId === 'string' && p.activeProviderId.trim()) {
            this.aiMemoryConfigState.activeProviderId = p.activeProviderId.trim()
          }
          const targetProviderId =
            typeof p.providerId === 'string' && p.providerId.trim()
              ? p.providerId.trim()
              : this.aiMemoryConfigState.activeProviderId
          if (p.providerConfig && typeof p.providerConfig === 'object') {
            this.aiMemoryConfigState.providers[targetProviderId] = {
              ...(this.aiMemoryConfigState.providers[targetProviderId] ?? {
                serverUrl: '',
                dataDir: '',
                binaryPath: '',
                defaultWorkspace: 'default'
              }),
              ...(p.providerConfig as Record<string, unknown>)
            }
          }
          const rustPatch =
            p.config && typeof p.config === 'object' && !Array.isArray(p.config)
              ? (p.config as Record<string, unknown>)
              : p
          await this.transport.call('memory.config.update', rustPatch).catch(() => null)
          return ok(await this.buildAiMemoryBootstrapSnapshot())
        }

        case 'aiMemory.runSetup': {
          const action = typeof p.action === 'string' && p.action ? p.action : 'setup'
          const snapshot = await this.buildAiMemoryBootstrapSnapshot()
          return ok({
            ok: true,
            action,
            message: 'Harpia Memory is ready.',
            output: 'Built-in SQLite FTS5 engine initialized.',
            snapshot
          })
        }

        default: {
          if (
            method.startsWith('agentSession.') ||
            method.startsWith('agentSessionAttachment.')
          ) {
            const sessionRes = await this.agentSessions.handleRpc(method, p, {
              resolveWorkspaceId: (sel) => this.resolveWorkspaceId(sel),
              resolveWorkspaceDisplayId: (harpiaWsId) => {
                const ws = this.workspaceById.get(harpiaWsId)
                return ws ? `${ws.projectId}::${ws.path}` : harpiaWsId
              },
              resolveWorkspacePath: (harpiaWsId) => this.workspaceById.get(harpiaWsId)?.path
            })
            if (sessionRes !== null) {
              this.invalidateCachesForMutation(method)
              return ok(sessionRes)
            }
          }

          const extended = await handleExtendedRuntimeRpc(
            {
              transport: this.transport,
              resolveWorktreeId: (params) => this.resolveWorktreeId(params),
              resolveWorkspacePath: (wsId) => this.workspaceById.get(wsId)?.path,
              lookupWorkspace: (wsId) => {
                const hit = this.workspaceById.get(wsId)
                return hit ? (hit as unknown as Record<string, unknown>) : undefined
              },
              refreshWorkspaceIndex: async () => {
                this.workspaceIndexGen += 1
                this.workspaceIndexCache = null
                this.refreshWorkspaceIndexPromise = null
                await this.refreshWorkspaceIndex(true)
              },
              layoutListeners: this.layoutListeners,
              resolveProjectId: async (params) => {
                const rawDirect =
                  (typeof params.projectId === 'string' && params.projectId) ||
                  (typeof params.repoId === 'string' && params.repoId) ||
                  (typeof params.repo === 'string' && params.repo) ||
                  (typeof params.id === 'string' && params.id) ||
                  null
                if (rawDirect) {
                  const clean = rawDirect.startsWith('id:') ? rawDirect.slice(3).trim() : rawDirect.trim()
                  if (clean) return clean
                }
                const pathVal =
                  (typeof params.rootPath === 'string' && params.rootPath) ||
                  (typeof params.path === 'string' && params.path) ||
                  null
                if (!pathVal) return null
                const list = await this.getProjectsRaw().catch(() => [])
                const normPath = normalizeWorkspacePath(pathVal)
                const found = list.find(
                  (proj) =>
                    proj.rootPath === pathVal ||
                    (proj.rootPath && normalizeWorkspacePath(proj.rootPath) === normPath)
                )
                if (found && typeof found.id === 'string') {
                  return String(found.id)
                }
                return null
              }
            },
            method,
            p
          )
          if (extended !== null) {
            if (extended.ok) {
              this.invalidateCachesForMutation(method)
            }
            return extended
          }

          // Try direct passthrough to harpia-core for any matching method name.
          try {
            const direct = await this.transport.call(method, p)
            this.invalidateCachesForMutation(method)
            return ok(direct === undefined ? null : direct)
          } catch (directError) {
            if (isUnknownMethodError(directError)) {
              return err('method_not_found', `Method not implemented: ${method}`)
            }
            const code = extractRpcErrorCode(directError)
            const msg = directError instanceof Error ? directError.message : String(directError)
            return err(code, msg)
          }
        }
      }
    } catch (e) {
      return err('harpia_rpc_error', e instanceof Error ? e.message : String(e))
    }
  }

  async subscribe(
    method: string,
    params: unknown,
    callbacks: SubscriptionCallbacks,
    _opts?: { buildUnsubscribe?: () => { method: string; params?: unknown } }
  ): Promise<{ unsubscribe: () => void; sendBinary?: (bytes: Uint8Array) => void }> {
    const p = (params ?? {}) as Record<string, unknown>

    if (method === 'agentSession.subscribe') {
      return this.agentSessions.subscribeSession(String(p.sessionId ?? ''), callbacks.onResponse)
    }

    if (method === 'agentSession.subscribeStatus') {
      return this.agentSessions.subscribeStatus(callbacks.onResponse)
    }

    if (method === 'agentSession.subscribeAvailability') {
      const agents = await this.agentSessions.getInstalledAgentIds()
      callbacks.onResponse(
        ok({
          type: 'snapshot',
          availability: Object.fromEntries(
            agents.map((agent) => [agent, { state: 'available' }])
          ),
          entries: agents.map((agent) => ({ agent, state: 'available' })),
          agents: agents.map((agent) => ({ agent, state: 'available' }))
        })
      )
      return { unsubscribe: () => {} }
    }

    if (method === 'accounts.subscribe') {
      const emitAccountsSnapshot = async (force = false): Promise<void> => {
        const bridgeSub = await handleAccountsExtendedRpc(
          'accounts.subscribe',
          p,
          this.transport
        ).catch(() => null)
        if (bridgeSub && bridgeSub.ok) {
          callbacks.onResponse(bridgeSub)
          return
        }
        const fallback = await this.call('accounts.list', {}, { force })
        if (fallback.ok) {
          callbacks.onResponse(ok({ type: 'snapshot', snapshot: fallback.result }))
        }
      }
      await emitAccountsSnapshot(false)
      const unsubAccount =
        this.transport.subscribe?.('account.changed', () => {
          this.invalidateCache('accounts.list')
          void emitAccountsSnapshot(true)
        }) ?? (() => {})
      const unsubRateLimit =
        this.transport.subscribe?.('ratelimit.updated', () => {
          this.invalidateCache('accounts.list')
          void emitAccountsSnapshot(true)
        }) ?? (() => {})
      return {
        unsubscribe: () => {
          unsubAccount()
          unsubRateLimit()
        }
      }
    }

    if (method === 'layout.subscribe') {
      const handle = await subscribeLayoutStream(
        p,
        this.transport,
        this.layoutListeners,
        (frame) => {
          callbacks.onResponse(ok(frame))
        }
      )
      return { unsubscribe: handle.unsubscribe }
    }

    if (method === 'browser.screencast') {
      const handle = await subscribeBrowserScreencast(p, callbacks, this.transport)
      return {
        unsubscribe: handle.unsubscribe,
        sendBinary: handle.sendBinary
      }
    }

    if (method === 'accounts.antigravityChatSignInSubscribe') {
      callbacks.onResponse(ok(buildEmptyAntigravityChatSignInStatus()))
      return { unsubscribe: () => {} }
    }

    if (method === 'accounts.antigravityLoginSubscribe') {
      callbacks.onResponse(ok({ loginRevision: 0 }))
      return { unsubscribe: () => {} }
    }

    if (method === 'wakatime.subscribeStatus') {
      const initial = await this.call('wakatime.getStatus', {})
      callbacks.onResponse(
        ok({
          type: 'ready',
          snapshot: initial.ok ? initial.result : null
        })
      )
      const unsub = this.onWakaTimeStatusChanged((snapshot) => {
        callbacks.onResponse(ok({ type: 'updated', snapshot }))
      })
      return { unsubscribe: unsub }
    }

    if (method === 'session.tabs.subscribe') {
      this.ensureSessionTabsHydrated()
      const wtId =
        typeof p.worktree === 'string'
          ? p.worktree
          : typeof p.worktreeId === 'string'
            ? p.worktreeId
            : ''
      const initialSnapshot = this.buildWorktreeTabsSnapshot(wtId)
      callbacks.onResponse(
        ok({
          type: 'snapshot',
          ...initialSnapshot,
          version: this.tabSnapshotVersion
        })
      )
      const listener = (event: Record<string, unknown>): void => {
        callbacks.onResponse(ok(event))
      }
      let bucket = this.sessionTabWorktreeListeners.get(wtId)
      if (!bucket) {
        bucket = new Set()
        this.sessionTabWorktreeListeners.set(wtId, bucket)
      }
      bucket.add(listener)
      return {
        unsubscribe: () => {
          const current = this.sessionTabWorktreeListeners.get(wtId)
          if (!current) return
          current.delete(listener)
          if (current.size === 0) {
            this.sessionTabWorktreeListeners.delete(wtId)
          }
        }
      }
    }

    if (method === 'session.tabs.subscribeAll') {
      this.ensureSessionTabsHydrated()
      const allSnapshots = this.buildAllWorktreeTabsSnapshots()
      const worktreesRecord = Object.fromEntries(
        allSnapshots.map((snap) => [String(snap.worktree ?? ''), snap])
      )
      callbacks.onResponse(
        ok({
          type: 'snapshot',
          worktree: '',
          tabs: Array.from(this.openTabs.values()),
          version: this.tabSnapshotVersion,
          worktrees: worktreesRecord,
          snapshots: allSnapshots,
          authoritative: true,
          activeGroupId: null,
          activeTabId: null,
          activeTabType: null,
          publicationEpoch: 'harpia-epoch-1',
          snapshotVersion: this.tabSnapshotVersion
        })
      )
      const listener = (event: Record<string, unknown>): void => {
        callbacks.onResponse(ok(event))
      }
      this.sessionTabListeners.add(listener)
      return {
        unsubscribe: () => {
          this.sessionTabListeners.delete(listener)
        }
      }
    }

    if (
      method === 'orchestration.workerApprovalsSubscribe' ||
      method === 'orchestration.workerDockSubscribe'
    ) {
      let emitted = false
      const sub = await subscribeOrchestrationStream(method, p, this.transport, {
        onResponse: (resp) => {
          emitted = true
          callbacks.onResponse(resp)
        },
        onError: () => {
          if (!emitted) {
            emitted = true
            callbacks.onResponse(
              method === 'orchestration.workerApprovalsSubscribe'
                ? ok({ type: 'snapshot', approvals: [] })
                : ok({ type: 'snapshot', workers: [] })
            )
          }
        },
        onClose: callbacks.onClose
      })
      if (sub) {
        return sub
      }
      callbacks.onResponse(
        method === 'orchestration.workerApprovalsSubscribe'
          ? ok({ type: 'snapshot', approvals: [] })
          : ok({ type: 'snapshot', workers: [] })
      )
      return { unsubscribe: () => {} }
    }

    if (method === 'managedRuntime.subscribe') {
      callbacks.onResponse(ok({ type: 'snapshot', state: 'idle' }))
      return { unsubscribe: () => {} }
    }

    if (method === 'files.watch') {
      const requestedWsId = await this.resolveWorktreeId(p)
      const requestedPath =
        typeof p.worktreePath === 'string' && p.worktreePath
          ? normalizeWorkspacePath(p.worktreePath)
          : requestedWsId
            ? normalizeWorkspacePath(this.workspaceById.get(requestedWsId)?.path ?? '')
            : ''
      const unsub = this.onFsChanged((payload) => {
        const eventWsId = typeof payload.workspaceId === 'string' ? payload.workspaceId : ''
        if (requestedWsId && eventWsId && eventWsId !== requestedWsId) {
          return
        }
        const mapped = this.mapFsChangedPayload(payload)
        if (!mapped) return
        if (requestedPath && normalizeWorkspacePath(mapped.worktreePath) !== requestedPath) {
          return
        }
        callbacks.onResponse(ok(mapped))
      })
      return { unsubscribe: unsub }
    }

    if (method === 'runtime.clientEvents.subscribe') {
      const unsub = this.onClientEvent((topic, payload) => {
        callbacks.onResponse(ok({ type: topic, topic, payload }))
      })
      return { unsubscribe: unsub }
    }

    // Event-only streams that do not expect an initial snapshot frame.
    if (
      method === 'agentSession.subscribeTurnCompletions' ||
      method === 'agentCliUpdate.subscribe'
    ) {
      return { unsubscribe: () => {} }
    }

    if (method === 'nativeChat.subscribe') {
      const sessionId = String(p.sessionId ?? '')
      const initial = await this.call('nativeChat.readSession', { sessionId })
      callbacks.onResponse(initial)

      let turnCounter = 0
      let activeTurnId: string | null = null
      let activeMessageId: string | null = null
      let activeBlocks: Array<{ type: 'text' | 'thinking'; text: string }> = []

      const ensureTurnId = (rawTurnId?: unknown): string => {
        if (typeof rawTurnId === 'string' && rawTurnId.trim()) {
          activeTurnId = rawTurnId.trim()
          return activeTurnId
        }
        if (!activeTurnId) {
          turnCounter += 1
          activeTurnId = `turn-${sessionId || 'chat'}-${turnCounter}`
        }
        return activeTurnId
      }

      const resetActiveTurn = (): void => {
        activeTurnId = null
        activeMessageId = null
        activeBlocks = []
      }

      const unsub =
        this.transport.subscribe?.('*', (ev) => {
          const rec = ev as unknown as Record<string, unknown>
          const topic = String(rec.topic ?? rec.type ?? '')
          if (topic !== 'chat.delta' && topic !== 'chat.status') return
          const payload = (rec.payload ?? rec) as Record<string, unknown>
          if (sessionId && payload.sessionId !== sessionId) return
          const now = Date.now()

          if (topic === 'chat.status') {
            const rawStatus = String(payload.status ?? 'idle').toLowerCase()
            const turnId = ensureTurnId(payload.turnId)
            const lifecycleState: 'working' | 'completed' | 'interrupted' =
              rawStatus === 'streaming' || rawStatus === 'working' || rawStatus === 'running'
                ? 'working'
                : rawStatus === 'cancelled' ||
                    rawStatus === 'error' ||
                    rawStatus === 'failed' ||
                    rawStatus === 'interrupted'
                  ? 'interrupted'
                  : 'completed'
            callbacks.onResponse(
              ok({
                type: 'appended',
                messages: [],
                lifecycle: { state: lifecycleState, turnId, timestamp: now }
              })
            )
            if (lifecycleState !== 'working') {
              resetActiveTurn()
            }
            return
          }

          const inner = (payload.event ?? payload) as Record<string, unknown>
          const kind = String(inner.kind ?? 'text')
          const text = typeof inner.text === 'string' ? inner.text : ''
          const turnId = ensureTurnId(inner.turnId ?? payload.turnId)

          if (kind === 'turn_complete' || kind === 'turn_error') {
            const lifecycleState: 'completed' | 'interrupted' =
              kind === 'turn_complete' ? 'completed' : 'interrupted'
            const completedMessages: Array<Record<string, unknown>> = []
            if (activeMessageId && activeBlocks.length > 0) {
              completedMessages.push({
                id: activeMessageId,
                role: 'assistant',
                source: 'transcript',
                turnId,
                state: 'completed',
                completedAt: now,
                blocks: activeBlocks.map((b) => ({ ...b })),
                timestamp: now
              })
            }
            callbacks.onResponse(
              ok({
                type: 'appended',
                messages: completedMessages,
                lifecycle: {
                  state: lifecycleState,
                  turnId,
                  timestamp: now
                }
              })
            )
            resetActiveTurn()
            return
          }

          if (text) {
            if (!activeMessageId) {
              activeMessageId = `msg-${sessionId || 'chat'}-${turnId}`
            }
            const blockType: 'thinking' | 'text' = kind === 'thinking' ? 'thinking' : 'text'
            const last = activeBlocks[activeBlocks.length - 1]
            if (last && last.type === blockType) {
              last.text += text
            } else {
              activeBlocks.push({ type: blockType, text })
            }
            callbacks.onResponse(
              ok({
                type: 'appended',
                messages: [
                  {
                    id: activeMessageId,
                    role: 'assistant',
                    source: 'transcript',
                    turnId,
                    state: 'streaming',
                    blocks: activeBlocks.map((b) => ({ ...b })),
                    timestamp: now
                  }
                ],
                lifecycle: {
                  state: 'working',
                  turnId,
                  timestamp: now
                }
              })
            )
          }
        }) ?? (() => {})
      return { unsubscribe: unsub }
    }

    if (method === 'terminal.multiplex') {
      type MultiplexStreamState = {
        streamId: number
        terminal: string
        uuid: string
        channelId: number
        cols: number
        rows: number
        unsubBinary: (() => void) | null
        ended: boolean
      }
      const streams = new Map<number, MultiplexStreamState>()
      let closed = false

      const emitBinary = (
        streamId: number,
        opcode: TerminalStreamOpcode,
        payload: Uint8Array = new Uint8Array(),
        seq = 0
      ): void => {
        if (closed) return
        callbacks.onBinary?.(encodeTerminalStreamFrame({ opcode, streamId, seq, payload }))
      }

      const emitEnd = (stream: MultiplexStreamState, exitCode: number | null): void => {
        if (stream.ended || closed) return
        stream.ended = true
        stream.unsubBinary?.()
        stream.unsubBinary = null
        streams.delete(stream.streamId)
        callbacks.onResponse(
          ok({
            type: 'end',
            streamId: stream.streamId,
            verdict: 'exited',
            exitCode
          })
        )
      }

      const unsubExit =
        this.transport.subscribe?.('*', (ev) => {
          if (closed) return
          const rec = ev as unknown as Record<string, unknown>
          const topic = String(rec.topic ?? rec.type ?? '')
          if (topic !== 'terminal.exited') return
          const payload = (rec.payload ?? rec) as Record<string, unknown>
          const evId = String(payload.id ?? '')
          const evPtyId = Number(payload.ptyId ?? 0)
          const exitCode = typeof payload.exitCode === 'number' ? payload.exitCode : null
          for (const stream of Array.from(streams.values())) {
            if (
              (evId && (stream.uuid === evId || stream.terminal === evId)) ||
              (evPtyId > 0 && stream.channelId === evPtyId)
            ) {
              emitEnd(stream, exitCode)
            }
          }
        }) ?? (() => {})

      const sendSnapshotForStream = async (
        stream: MultiplexStreamState,
        requestId?: number
      ): Promise<void> => {
        let initialContent = ''
        let exitedCode: number | null = null
        let isDead = false
        if (stream.uuid) {
          const readRes = (await this.transport
            .call('terminal.read', { id: stream.uuid })
            .catch(() => null)) as Record<string, unknown> | null
          if (readRes) {
            initialContent = typeof readRes.content === 'string' ? readRes.content : ''
            if (readRes.alive === false) {
              isDead = true
              exitedCode = typeof readRes.exitCode === 'number' ? readRes.exitCode : 0
            }
          }
        }
        if (closed || !streams.has(stream.streamId)) return
        emitBinary(
          stream.streamId,
          TerminalStreamOpcode.SnapshotStart,
          encodeTerminalStreamJson({
            cols: stream.cols,
            rows: stream.rows,
            scrollbackRows: 0,
            ...(typeof requestId === 'number' ? { requestId } : {})
          })
        )
        if (initialContent) {
          emitBinary(
            stream.streamId,
            TerminalStreamOpcode.SnapshotChunk,
            encodeTerminalStreamText(initialContent)
          )
        }
        emitBinary(stream.streamId, TerminalStreamOpcode.SnapshotEnd)
        if (isDead) {
          emitEnd(stream, exitedCode)
        }
      }

      const sendBinary = (bytes: Uint8Array): void => {
        if (closed) return
        const frame = decodeTerminalStreamFrame(bytes)
        if (!frame) return

        if (frame.opcode === TerminalStreamOpcode.Subscribe) {
          const payload = decodeTerminalStreamJson<{
            streamId?: number
            terminal?: string
            viewport?: { cols?: number; rows?: number }
          }>(frame.payload)
          const streamId = Number(payload?.streamId ?? frame.streamId)
          const terminal = String(payload?.terminal ?? '')
          if (!Number.isInteger(streamId) || streamId <= 0 || !terminal) return

          const prior = streams.get(streamId)
          if (prior) {
            prior.unsubBinary?.()
            streams.delete(streamId)
          }

          const uuid = this.resolveTerminalUuid(terminal)
          const channelId = this.resolveTerminalChannelId(terminal)
          const cols =
            typeof payload?.viewport?.cols === 'number' && payload.viewport.cols > 0
              ? payload.viewport.cols
              : 120
          const rows =
            typeof payload?.viewport?.rows === 'number' && payload.viewport.rows > 0
              ? payload.viewport.rows
              : 32

          const stream: MultiplexStreamState = {
            streamId,
            terminal,
            uuid,
            channelId,
            cols,
            rows,
            unsubBinary: null,
            ended: false
          }
          streams.set(streamId, stream)

          callbacks.onResponse(
            ok({
              type: 'subscribed',
              streamId,
              terminal,
              streamGeneration: `harpia-stream-${streamId}`
            })
          )

          if (uuid && payload?.viewport && cols > 0 && rows > 0) {
            void this.transport.call('terminal.resize', { id: uuid, cols, rows }).catch(() => {})
          }

          if (channelId > 0 && this.transport.subscribeBinary) {
            stream.unsubBinary = this.transport.subscribeBinary(channelId, (binFrame) => {
              if (closed || stream.ended) return
              if (binFrame.opcode === BinaryOpcode.Close) {
                emitEnd(stream, 0)
                return
              }
              if (binFrame.payload.byteLength > 0) {
                emitBinary(stream.streamId, TerminalStreamOpcode.Output, binFrame.payload, 0)
              }
            })
          }

          void sendSnapshotForStream(stream)
          return
        }

        if (frame.opcode === TerminalStreamOpcode.Unsubscribe) {
          const stream = streams.get(frame.streamId)
          if (stream) {
            stream.ended = true
            stream.unsubBinary?.()
            stream.unsubBinary = null
            streams.delete(frame.streamId)
          }
          return
        }

        const stream = streams.get(frame.streamId)
        if (!stream || stream.ended) return

        if (frame.opcode === TerminalStreamOpcode.Input) {
          const data = decodeTerminalStreamText(frame.payload)
          if (stream.uuid) {
            void this.transport.call('terminal.write', { id: stream.uuid, data }).catch(() => {})
          }
          return
        }

        if (
          frame.opcode === TerminalStreamOpcode.Resize ||
          frame.opcode === TerminalStreamOpcode.ClaimViewport
        ) {
          const dims = decodeTerminalStreamJson<{ cols?: number; rows?: number }>(frame.payload)
          const cols = Number(dims?.cols ?? 0)
          const rows = Number(dims?.rows ?? 0)
          if (cols > 0 && rows > 0) {
            stream.cols = cols
            stream.rows = rows
            if (stream.uuid) {
              void this.transport
                .call('terminal.resize', { id: stream.uuid, cols, rows })
                .catch(() => {})
            }
          }
          return
        }

        if (frame.opcode === TerminalStreamOpcode.SnapshotRequest) {
          const req = decodeTerminalStreamJson<{ requestId?: number }>(frame.payload)
          void sendSnapshotForStream(stream, req?.requestId)
        }
      }

      callbacks.onResponse(ok({ type: 'ready' }))

      return {
        sendBinary,
        unsubscribe: () => {
          closed = true
          unsubExit()
          for (const stream of streams.values()) {
            stream.ended = true
            stream.unsubBinary?.()
            stream.unsubBinary = null
          }
          streams.clear()
        }
      }
    }

    if (method === 'terminal.subscribe') {
      const selector = p.terminal ?? p.handle ?? p.ptyId ?? p.id
      const uuid = this.resolveTerminalUuid(selector)
      const channelId = this.resolveTerminalChannelId(p.channelId ?? selector)
      let unsubscribed = false
      let exited = false

      const emitExit = (exitCode: number): void => {
        if (unsubscribed || exited) return
        exited = true
        callbacks.onResponse(ok({ type: 'exit', exitCode }))
      }

      const decoder = new TextDecoder()
      const unsubBinary =
        channelId > 0
          ? (this.transport.subscribeBinary?.(channelId, (frame) => {
              if (unsubscribed) return
              if (frame.opcode === BinaryOpcode.Close) {
                const tail = decoder.decode()
                if (tail) {
                  callbacks.onResponse(ok({ type: 'data', data: tail }))
                }
                return
              }
              const text = decoder.decode(frame.payload, { stream: true })
              if (text) {
                callbacks.onResponse(ok({ type: 'data', data: text }))
              }
            }) ?? (() => {}))
          : () => {}

      const unsubExit =
        this.transport.subscribe?.('*', (ev) => {
          if (unsubscribed) return
          const rec = ev as unknown as Record<string, unknown>
          const topic = String(rec.topic ?? rec.type ?? '')
          if (topic !== 'terminal.exited') return
          const payload = (rec.payload ?? rec) as Record<string, unknown>
          const evId = String(payload.id ?? '')
          const evPtyId = Number(payload.ptyId ?? 0)
          if ((uuid && evId === uuid) || (channelId > 0 && evPtyId === channelId)) {
            emitExit(typeof payload.exitCode === 'number' ? payload.exitCode : 0)
          }
        }) ?? (() => {})

      if (uuid) {
        const replay = (await this.transport
          .call('terminal.read', { id: uuid })
          .catch(() => null)) as Record<string, unknown> | null
        if (!unsubscribed && replay) {
          if (typeof replay.content === 'string' && replay.content.length > 0) {
            callbacks.onResponse(ok({ type: 'data', data: replay.content }))
          }
          if (replay.alive === false) {
            emitExit(typeof replay.exitCode === 'number' ? replay.exitCode : 0)
          }
        }
      }

      return {
        unsubscribe: () => {
          unsubscribed = true
          unsubBinary()
          unsubExit()
        }
      }
    }

    // Abortable one-shot RPCs (e.g. git.status, settings.getAgentLaunch, files.listAll, github.prForBranch)
    const response = await this.call(method, params)
    callbacks.onResponse(response)
    return { unsubscribe: () => {} }
  }

  private async buildAiMemoryBootstrapSnapshot(): Promise<{
    config: {
      activeProviderId: string
      providers: Record<string, Record<string, unknown>>
      projectLinks: Record<string, unknown>
    }
    providers: Array<Record<string, unknown>>
    status: Record<string, unknown>
    projects: Array<Record<string, unknown>>
    linkedRepos: unknown[]
  }> {
    const rawPages = await this.transport
      .call<unknown>('memory.list', {})
      .catch(() => [])
    const pages = Array.isArray(rawPages)
      ? rawPages
      : rawPages && typeof rawPages === 'object' && Array.isArray((rawPages as { pages?: unknown[] }).pages)
        ? (rawPages as { pages: unknown[] }).pages
        : []
    const pageCount = pages.length
    const status = {
      providerId: this.aiMemoryConfigState.activeProviderId,
      providerName: 'Harpia Memory',
      installed: true,
      running: true,
      version: '0.1.0',
      projectCount: 1,
      pageCount,
      authSource: 'auto-detected' as const
    }
    return {
      config: {
        activeProviderId: this.aiMemoryConfigState.activeProviderId,
        providers: { ...this.aiMemoryConfigState.providers },
        projectLinks: { ...this.aiMemoryConfigState.projectLinks }
      },
      providers: [
        {
          id: 'harpia-local',
          name: 'Harpia Memory',
          description: 'Built-in SQLite FTS5 knowledge base powered by harpia-core.',
          capabilities: {
            supportsProjects: true,
            supportsPages: true,
            supportsSearch: true,
            supportsCreateEdit: true,
            supportsDeleteRestore: true,
            supportsImport: true,
            supportsExport: true,
            supportsProjectLink: false,
            supportsWebUi: false,
            supportsMaintenance: true
          }
        }
      ],
      status,
      projects: [
        {
          workspace: 'default',
          project: 'harpia-studio',
          pageCount,
          updatedAt: new Date().toISOString()
        }
      ],
      linkedRepos: []
    }
  }

  private normalizeGlobalRuleStatus(
    rawStatus: unknown,
    linked: boolean
  ): GlobalRulesTargetStatus {
    const s = String(rawStatus ?? '').trim().toLowerCase()
    if (
      s === 'conflict' ||
      s === 'modified' ||
      s === 'custom' ||
      s === 'custom-symlink' ||
      s === 'external-symlink'
    ) {
      return 'conflict'
    }
    if (
      s === 'linked' ||
      s === 'copied' ||
      s === 'stale-copy' ||
      s === 'unlinked' ||
      s === 'error'
    ) {
      return s
    }
    return linked ? 'linked' : 'unlinked'
  }

  private async buildGlobalRulesState(
    diskStatusOverride?: Record<string, unknown> | null
  ): Promise<Record<string, unknown>> {
    const [rawDiskRes, installedRes] = await Promise.all([
      diskStatusOverride
        ? Promise.resolve(diskStatusOverride)
        : this.transport
            .call<Record<string, unknown>>('rules.status', {})
            .catch(() =>
              this.transport
                .call<Record<string, unknown>>('rules.read', {})
                .catch((): Record<string, unknown> => ({
                  canonicalPath: '~/.agents/AGENTS.md',
                  content: '',
                  targets: []
                }))
            ),
      this.getInstalledAgentsCached()
    ])
    const diskRes: Record<string, unknown> =
      rawDiskRes && typeof rawDiskRes === 'object' ? rawDiskRes : {}

    const installedAgentIds = new Set(
      (installedRes?.agents ?? [])
        .filter((a) => a.installed === true)
        .map((a) => a.id)
    )
    const content = typeof diskRes?.content === 'string' ? diskRes.content : ''
    const canonicalPath =
      typeof diskRes?.canonicalPath === 'string' && diskRes.canonicalPath.length > 0
        ? diskRes.canonicalPath
        : '~/.agents/AGENTS.md'
    const rawTargets = Array.isArray(diskRes?.targets)
      ? (diskRes.targets as Array<Record<string, unknown>>)
      : []
    const diskById = new Map<string, Record<string, unknown>>()
    for (const t of rawTargets) {
      const id = String(t?.id ?? t?.targetId ?? '').trim().toLowerCase()
      if (id) diskById.set(id, t)
    }
    const exists =
      typeof diskRes?.exists === 'boolean'
        ? diskRes.exists
        : content.trim().length > 0 || rawTargets.some((t) => Boolean(t?.exists))

    const targets = GLOBAL_RULES_TARGETS.map((spec) => {
      const detectedAgents = spec.agents.filter((a) => installedAgentIds.has(a))
      const installed = detectedAgents.length > 0
      const disk = diskById.get(spec.id.toLowerCase())
      const linked = Boolean(disk?.linked)
      const targetExists = Boolean(disk?.exists)
      const isSymlink = Boolean(disk?.isSymlink)
      const hasBackup = Boolean(disk?.hasBackup)
      const status = this.normalizeGlobalRuleStatus(disk?.status, linked)
      const targetPath =
        typeof disk?.path === 'string' && disk.path.trim()
          ? disk.path.trim()
          : spec.defaultDisplayPath
      const linkMode = isSymlink
        ? ('symlink' as const)
        : linked || status === 'copied' || status === 'stale-copy'
          ? ('copy' as const)
          : undefined
      return {
        id: spec.id,
        displayName: spec.displayName,
        agents: [...spec.agents],
        detectedAgents,
        iconAgent: spec.iconAgent,
        installed,
        targetPath,
        displayPath: spec.defaultDisplayPath,
        linked,
        exists: targetExists,
        isSymlink,
        hasBackup,
        status,
        ...(linkMode ? { linkMode } : {})
      }
    })

    return {
      canonicalPath,
      canonicalDisplayPath:
        typeof diskRes?.source === 'string' && diskRes.source !== 'harpia'
          ? diskRes.source
          : canonicalPath,
      backupDisplayPath: '~/.agents/AGENTS.md.bak',
      exists,
      content,
      updatedAtMs: exists ? Date.now() : null,
      targets
    }
  }

  private ensureSessionTabsHydrated(): void {
    if (this.sessionTabsHydrated) return
    this.sessionTabsHydrated = true
    const ui = this.readUiStateCached()
    const persisted =
      ui.studioSessionTabs && typeof ui.studioSessionTabs === 'object'
        ? (ui.studioSessionTabs as Record<string, unknown>)
        : null
    if (!persisted) return
    if (Array.isArray(persisted.tabs)) {
      for (const rawTab of persisted.tabs) {
        if (!rawTab || typeof rawTab !== 'object' || Array.isArray(rawTab)) continue
        const rec = rawTab as Record<string, unknown>
        const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : ''
        if (id && !this.openTabs.has(id)) {
          this.openTabs.set(id, { ...rec })
        }
      }
    }
    if (Array.isArray(persisted.closedTabs)) {
      this.closedTabsStack = persisted.closedTabs
        .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object' && !Array.isArray(t)))
        .slice(-50)
    }
    if (
      persisted.activeTabIdByWorktree &&
      typeof persisted.activeTabIdByWorktree === 'object' &&
      !Array.isArray(persisted.activeTabIdByWorktree)
    ) {
      for (const [wt, tid] of Object.entries(
        persisted.activeTabIdByWorktree as Record<string, unknown>
      )) {
        if (typeof tid === 'string' && tid) {
          this.activeTabIdByWorktree.set(wt, tid)
        }
      }
    }
    if (typeof persisted.version === 'number' && persisted.version > this.tabSnapshotVersion) {
      this.tabSnapshotVersion = persisted.version
    }
  }

  private persistSessionTabsToUiState(): void {
    const ui = this.readUiStateCached()
    this.cachedUiState = {
      ...ui,
      studioSessionTabs: {
        tabs: Array.from(this.openTabs.values()),
        closedTabs: this.closedTabsStack.slice(-50),
        activeTabIdByWorktree: Object.fromEntries(this.activeTabIdByWorktree.entries()),
        version: this.tabSnapshotVersion
      }
    }
    this.scheduleUiStatePersist()
    void this.flushUiStateSave()
  }

  private buildWorktreeTabsSnapshot(worktree: string): Record<string, unknown> {
    const tabs = Array.from(this.openTabs.values())
      .filter((t) => !worktree || String(t.worktreeId ?? '') === worktree)
      .sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0))
    const activeTabId =
      (worktree ? this.activeTabIdByWorktree.get(worktree) : null) ??
      (typeof tabs[0]?.id === 'string' ? tabs[0].id : null)
    const activeTab = activeTabId ? tabs.find((t) => t.id === activeTabId) : null
    const rawType = typeof activeTab?.type === 'string' ? activeTab.type : null
    const activeTabType =
      rawType === 'terminal' ||
      rawType === 'markdown' ||
      rawType === 'file' ||
      rawType === 'browser' ||
      rawType === 'agent-session'
        ? rawType
        : null
    return {
      worktree,
      publicationEpoch: 'harpia-epoch-1',
      snapshotVersion: this.tabSnapshotVersion,
      activeGroupId: tabs.length > 0 ? 'group-default' : null,
      activeTabId,
      activeTabType,
      tabs
    }
  }

  private buildAllWorktreeTabsSnapshots(): Array<Record<string, unknown>> {
    const worktrees = new Set<string>()
    for (const tab of this.openTabs.values()) {
      const wt = String(tab.worktreeId ?? '')
      if (wt) worktrees.add(wt)
    }
    return Array.from(worktrees).map((wt) => this.buildWorktreeTabsSnapshot(wt))
  }

  private bumpSessionTabsVersion(worktreeId?: string): void {
    this.tabSnapshotVersion += 1
    this.persistSessionTabsToUiState()

    if (worktreeId !== undefined) {
      const wtSnapshot = this.buildWorktreeTabsSnapshot(worktreeId)
      const wtEvent = {
        type: 'updated',
        ...wtSnapshot,
        version: this.tabSnapshotVersion
      }
      const exactListeners = this.sessionTabWorktreeListeners.get(worktreeId)
      if (exactListeners) {
        for (const fn of exactListeners) {
          try {
            fn(wtEvent)
          } catch {
            // Ignore listener errors.
          }
        }
      }
      if (worktreeId !== '') {
        const wildcardListeners = this.sessionTabWorktreeListeners.get('')
        if (wildcardListeners) {
          for (const fn of wildcardListeners) {
            try {
              fn(wtEvent)
            } catch {
              // Ignore listener errors.
            }
          }
        }
      }
    }

    if (this.sessionTabListeners.size > 0) {
      const allEvent = {
        type: 'updated',
        worktree: worktreeId ?? '',
        tabs: Array.from(this.openTabs.values()),
        version: this.tabSnapshotVersion,
        snapshots: this.buildAllWorktreeTabsSnapshots(),
        authoritative: true,
        activeGroupId: null,
        activeTabId: null,
        activeTabType: null,
        publicationEpoch: 'harpia-epoch-1',
        snapshotVersion: this.tabSnapshotVersion
      }
      for (const fn of this.sessionTabListeners) {
        try {
          fn(allEvent)
        } catch {
          // Ignore listener errors.
        }
      }
    }
  }

  private readUiStateCached(): Record<string, unknown> {
    if (this.cachedUiState) {
      return this.cachedUiState
    }
    try {
      const raw = localStorage.getItem('harpia.ui.state')
      const stored = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      this.cachedUiState = {
        workspaceStatuses: [],
        contextualToursAutoEligible: false,
        ...stored
      }
    } catch {
      this.cachedUiState = {
        workspaceStatuses: [],
        contextualToursAutoEligible: false
      }
    }
    return this.cachedUiState
  }

  private flushUiStateSave(): Promise<void> {
    this.uiStateSavePending = true
    if (this.uiStateSavePromise) {
      return this.uiStateSavePromise
    }
    this.uiStateSaveInFlight = true
    const run = (async () => {
      try {
        while (this.uiStateSavePending) {
          this.uiStateSavePending = false
          const snapshot = this.cachedUiState
          if (!snapshot) break
          const serialized = JSON.stringify(snapshot)
          if (serialized === this.lastSavedUiStateJson) continue
          try {
            const saved = (await this.transport.call('uiState.save', {
              key: 'studio.ui',
              value: snapshot,
              expectedRevision: this.uiStateRevision
            })) as { revision?: number } | null
            if (saved && typeof saved.revision === 'number') {
              this.uiStateRevision = saved.revision
              this.lastSavedUiStateRevision = saved.revision
            }
            this.lastSavedUiStateJson = serialized
            this.uiStateHydratedFromHost = true
          } catch (saveErr) {
            const msg = saveErr instanceof Error ? saveErr.message.toLowerCase() : String(saveErr).toLowerCase()
            const isRevisionConflict = msg.includes('revision') || msg.includes('conflict')
            if (isRevisionConflict) {
              try {
                const saved = (await this.transport.call('uiState.save', {
                  key: 'studio.ui',
                  value: snapshot,
                  expectedRevision: null
                })) as { revision?: number } | null
                if (saved && typeof saved.revision === 'number') {
                  this.uiStateRevision = saved.revision
                  this.lastSavedUiStateRevision = saved.revision
                }
                this.lastSavedUiStateJson = serialized
                this.uiStateHydratedFromHost = true
              } catch {
                // Keep local durability when backend is offline.
              }
            }
          }
        }
      } finally {
        this.uiStateSaveInFlight = false
        this.uiStateSavePromise = null
      }
    })()
    this.uiStateSavePromise = run
    return run
  }

  private scheduleUiStatePersist(): void {
    if (this.uiStatePersistScheduled) return
    this.uiStatePersistScheduled = true
    queueMicrotask(() => {
      this.uiStatePersistScheduled = false
      if (!this.cachedUiState) return
      try {
        localStorage.setItem('harpia.ui.state', JSON.stringify(this.cachedUiState))
      } catch {
        // Ignore storage quota errors.
      }
    })
  }

  private readInstalledBundledSkills(): string[] {
    if (this.cachedInstalledBundledSkills !== null) {
      return [...this.cachedInstalledBundledSkills]
    }
    try {
      const raw = localStorage.getItem('harpia.bundledSkills.v1')
      const parsed = raw ? (JSON.parse(raw) as unknown) : []
      this.cachedInstalledBundledSkills = Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : []
      return [...this.cachedInstalledBundledSkills]
    } catch {
      this.cachedInstalledBundledSkills = []
      return []
    }
  }

  private writeInstalledBundledSkills(names: string[]): void {
    this.cachedInstalledBundledSkills = [...names]
    try {
      localStorage.setItem('harpia.bundledSkills.v1', JSON.stringify(names))
    } catch {
      // Ignore storage quota errors.
    }
  }

  private async detectSkillInstallProviders(): Promise<string[]> {
    const allowed = new Set(['claude', 'codex', 'gemini', 'antigravity', 'copilot'])
    try {
      const res = await this.getInstalledAgentsCached()
      const found = (res?.agents ?? [])
        .filter((a) => a.installed === true)
        .map((a) => {
          const id = a.id.toLowerCase()
          if (id.includes('claude')) return 'claude'
          if (id.includes('codex')) return 'codex'
          if (id.includes('gemini')) return 'gemini'
          if (id.includes('antigravity') || id.includes('agy')) return 'antigravity'
          if (id.includes('copilot')) return 'copilot'
          return ''
        })
        .filter((id) => allowed.has(id))
      if (found.length > 0) {
        return Array.from(new Set(found))
      }
    } catch {
      // Fall back to standard local providers below.
    }
    return ['claude', 'codex', 'gemini']
  }

  private computeFakeSha256Hex(input: string): string {
    // Deterministic 64-char hex digest matching PlanDigestSchema (/^[0-9a-f]{64}$/).
    let h1 = 0x811c9dc5
    let h2 = 0x9e3779b9
    for (let i = 0; i < input.length; i += 1) {
      const c = input.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
    }
    const base = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
    return base.repeat(4).slice(0, 64)
  }

  private resetMultiRepoCatalogCache(): void {
    this.multiRepoCatalog = createEmptyMultiRepoCatalog()
    this.multiRepoCatalogHydrated = false
    this.multiRepoCatalogHydratePromise = null
  }

  private invalidateWorkspaceIndex(): void {
    this.workspaceIndexGen += 1
    this.workspaceIndexCache = null
    this.refreshWorkspaceIndexPromise = null
  }

  private getSettingsEntriesCached(force = false): Promise<Record<string, unknown>> {
    return this.cachedFetch(
      'settings.get',
      3_000,
      async () => {
        const defaults = {
          theme: 'dark',
          agentDefaultSurface: 'chat',
          nativeChatProviders: {
            claude: true,
            codex: true,
            copilot: true,
            antigravity: true,
            gemini: true
          }
        }
        try {
          const res = (await this.transport.call('settings.get', {})) as Record<string, unknown>
          const saved =
            res && typeof res.entries === 'object' && res.entries !== null
              ? (res.entries as Record<string, unknown>)
              : res && typeof res.settings === 'object' && res.settings !== null
                ? (res.settings as Record<string, unknown>)
                : {}
          return { ...defaults, ...saved }
        } catch {
          return defaults
        }
      },
      force
    )
  }

  private async ensureMultiRepoCatalogLoaded(force = false): Promise<PersistedMultiRepoCatalog> {
    if (!force && this.multiRepoCatalogHydrated) {
      return this.multiRepoCatalog
    }
    if (!force && this.multiRepoCatalogHydratePromise) {
      return this.multiRepoCatalogHydratePromise
    }
    const inFlight = this.getSettingsEntriesCached(force)
      .then((entries) => {
        this.multiRepoCatalog = parseMultiRepoCatalog(entries[MULTI_REPO_CATALOG_SETTINGS_KEY])
        this.multiRepoCatalogHydrated = true
        return this.multiRepoCatalog
      })
      .finally(() => {
        if (this.multiRepoCatalogHydratePromise === inFlight) {
          this.multiRepoCatalogHydratePromise = null
        }
      })
    this.multiRepoCatalogHydratePromise = inFlight
    return inFlight
  }

  private async persistMultiRepoCatalog(): Promise<void> {
    this.multiRepoCatalogSaveInFlight = true
    try {
      await this.transport.call('settings.set', {
        key: MULTI_REPO_CATALOG_SETTINGS_KEY,
        value: this.multiRepoCatalog
      })
      this.invalidateCache('settings.get')
      this.multiRepoCatalogHydrated = true
    } finally {
      this.multiRepoCatalogSaveInFlight = false
    }
  }

  private mapProjectToRepoWithCatalog(
    project: RawProject,
    catalog: PersistedMultiRepoCatalog
  ): Repo {
    const base = mapProjectToRepo(project)
    const override = catalog.repoOverridesById[project.id]
    const meta = catalog.projectsById[project.id]
    const createdAt = Number(base.createdAt ?? base.addedAt ?? Date.now())
    const kind: 'git' | 'folder' =
      override?.kind ?? meta?.kind ?? (project.kind === 'folder' ? 'folder' : 'git')
    const displayName =
      typeof meta?.displayName === 'string' && meta.displayName.trim()
        ? meta.displayName.trim()
        : String(base.displayName ?? '')
    const badgeColor =
      typeof override?.badgeColor === 'string'
        ? override.badgeColor
        : typeof meta?.badgeColor === 'string'
          ? meta.badgeColor
          : String(base.badgeColor ?? '#D9531E')
    const repoIcon =
      override?.repoIcon !== undefined
        ? override.repoIcon
        : meta?.repoIcon !== undefined
          ? meta.repoIcon
          : undefined
    const hiddenAt =
      typeof override?.hiddenAt === 'number'
        ? override.hiddenAt
        : override?.hiddenAt === null
          ? undefined
          : project.hidden === true
            ? createdAt
            : undefined
    const projectGroupId = override?.groupId !== undefined ? override.groupId : undefined
    const projectGroupOrder =
      typeof override?.projectGroupOrder === 'number' ? override.projectGroupOrder : undefined

    return {
      ...(base as unknown as Repo),
      displayName,
      badgeColor,
      kind,
      addedAt: Number(base.addedAt ?? createdAt),
      ...(repoIcon !== undefined ? { repoIcon } : {}),
      ...(hiddenAt !== undefined ? { hiddenAt } : {}),
      ...(projectGroupId !== undefined ? { projectGroupId } : {}),
      ...(projectGroupOrder !== undefined ? { projectGroupOrder } : {})
    }
  }

  private buildProjectFromRaw(raw: RawProject, catalog: PersistedMultiRepoCatalog): Project {
    const meta = catalog.projectsById[raw.id]
    const override = catalog.repoOverridesById[raw.id]
    const createdAt = Number(meta?.createdAt ?? raw.createdAtMs ?? raw.createdAt ?? Date.now())
    const updatedAt = Number(meta?.updatedAt ?? raw.updatedAtMs ?? raw.updatedAt ?? createdAt)
    const kind: 'git' | 'folder' =
      override?.kind ?? meta?.kind ?? (raw.kind === 'folder' ? 'folder' : 'git')
    const rootPath = String(raw.rootPath ?? raw.path ?? '')
    const displayName =
      meta?.displayName?.trim() ||
      String(raw.displayName ?? raw.name ?? '').trim() ||
      basenameFromPath(rootPath)
    const sourceRepoIds =
      Array.isArray(meta?.sourceRepoIds) && meta.sourceRepoIds.length > 0
        ? [...meta.sourceRepoIds]
        : [raw.id]

    return {
      id: raw.id,
      displayName,
      badgeColor: meta?.badgeColor ?? override?.badgeColor ?? '#D9531E',
      ...(meta?.repoIcon !== undefined
        ? { repoIcon: meta.repoIcon }
        : override?.repoIcon !== undefined
          ? { repoIcon: override.repoIcon }
          : {}),
      kind,
      ...(meta?.shortCode ? { shortCode: meta.shortCode } : {}),
      ...(meta?.isStandalone ? { isStandalone: true } : {}),
      ...(Array.isArray(meta?.members) && meta.members.length > 0 ? { members: meta.members } : {}),
      ...(meta?.config ? { config: meta.config } : {}),
      ...(typeof meta?.configUpdatedAt === 'number'
        ? { configUpdatedAt: meta.configUpdatedAt }
        : {}),
      ...(meta?.localWindowsRuntimePreference
        ? { localWindowsRuntimePreference: meta.localWindowsRuntimePreference }
        : {}),
      sourceRepoIds,
      createdAt,
      updatedAt
    }
  }

  private buildStandaloneProject(id: string, meta: PersistedProjectMetadata): Project {
    const createdAt = Number(meta.createdAt ?? Date.now())
    const updatedAt = Number(meta.updatedAt ?? createdAt)
    return {
      id,
      displayName: meta.displayName?.trim() || id,
      badgeColor: meta.badgeColor ?? '#D9531E',
      ...(meta.repoIcon !== undefined ? { repoIcon: meta.repoIcon } : {}),
      ...(meta.kind ? { kind: meta.kind } : {}),
      ...(meta.shortCode ? { shortCode: meta.shortCode } : {}),
      isStandalone: meta.isStandalone ?? true,
      ...(Array.isArray(meta.members) ? { members: meta.members } : {}),
      ...(meta.config ? { config: meta.config } : {}),
      ...(typeof meta.configUpdatedAt === 'number'
        ? { configUpdatedAt: meta.configUpdatedAt }
        : {}),
      ...(meta.localWindowsRuntimePreference
        ? { localWindowsRuntimePreference: meta.localWindowsRuntimePreference }
        : {}),
      sourceRepoIds: Array.isArray(meta.sourceRepoIds) ? [...meta.sourceRepoIds] : [],
      createdAt,
      updatedAt
    }
  }

  async listProjects(force = false): Promise<Project[]> {
    const [{ projects: rawProjects }, catalog] = await Promise.all([
      this.refreshWorkspaceIndex(force),
      this.ensureMultiRepoCatalogLoaded(force)
    ])
    const result: Project[] = []
    const seenIds = new Set<string>()
    for (const raw of rawProjects) {
      seenIds.add(raw.id)
      result.push(this.buildProjectFromRaw(raw, catalog))
    }
    for (const [id, meta] of Object.entries(catalog.projectsById)) {
      if (seenIds.has(id)) continue
      if (!meta.isStandalone && (!meta.members || meta.members.length === 0)) continue
      result.push(this.buildStandaloneProject(id, meta))
    }
    return result
  }

  async listProjectHostSetups(force = false): Promise<ProjectHostSetup[]> {
    const [{ projects: rawProjects }, catalog] = await Promise.all([
      this.refreshWorkspaceIndex(force),
      this.ensureMultiRepoCatalogLoaded(force)
    ])
    return rawProjects.map((raw) => {
      const repo = this.mapProjectToRepoWithCatalog(raw, catalog)
      const createdAt = Number(raw.createdAtMs ?? raw.createdAt ?? repo.addedAt ?? Date.now())
      const updatedAt = Number(raw.updatedAtMs ?? raw.updatedAt ?? createdAt)
      return {
        id: `setup_${repo.id}`,
        projectId: repo.id,
        hostId: 'local',
        repoId: repo.id,
        path: repo.path,
        displayName: repo.displayName,
        kind: repo.kind === 'folder' ? 'folder' : 'git',
        setupState: 'ready',
        setupMethod: 'imported-existing-folder',
        createdAt,
        updatedAt
      }
    })
  }

  async createProject(args: ProjectCreateArgs): Promise<Project> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const now = Date.now()
    const id = args.id?.trim() || `project_${now}_${Math.random().toString(36).slice(2, 8)}`
    const meta: PersistedProjectMetadata = {
      id,
      displayName: args.displayName.trim() || 'Project',
      badgeColor: args.badgeColor ?? '#D9531E',
      ...(args.repoIcon !== undefined ? { repoIcon: args.repoIcon } : {}),
      ...(args.shortCode ? { shortCode: args.shortCode } : {}),
      isStandalone: true,
      ...(Array.isArray(args.members) ? { members: args.members } : {}),
      ...(args.config ? { config: args.config } : {}),
      sourceRepoIds: [],
      createdAt: now,
      updatedAt: now,
      configUpdatedAt: now
    }
    catalog.projectsById[id] = meta
    await this.persistMultiRepoCatalog()
    return this.buildStandaloneProject(id, meta)
  }

  async updateProject(args: ProjectUpdateArgs): Promise<Project | null> {
    const [{ projects: rawProjects }, catalog] = await Promise.all([
      this.refreshWorkspaceIndex(),
      this.ensureMultiRepoCatalogLoaded()
    ])
    const raw = rawProjects.find((proj) => proj.id === args.projectId)
    const existingMeta = catalog.projectsById[args.projectId]
    if (!raw && !existingMeta) {
      return null
    }
    const now = Date.now()
    const updates = args.updates ?? {}
    const nextMeta: PersistedProjectMetadata = {
      ...(existingMeta ?? { id: args.projectId }),
      id: args.projectId,
      ...(updates.displayName !== undefined ? { displayName: updates.displayName } : {}),
      ...(updates.badgeColor !== undefined ? { badgeColor: updates.badgeColor } : {}),
      ...(updates.repoIcon !== undefined ? { repoIcon: updates.repoIcon } : {}),
      ...(updates.shortCode !== undefined ? { shortCode: updates.shortCode } : {}),
      ...(updates.members !== undefined ? { members: updates.members } : {}),
      ...(updates.config !== undefined ? { config: updates.config } : {}),
      ...(updates.localWindowsRuntimePreference !== undefined
        ? { localWindowsRuntimePreference: updates.localWindowsRuntimePreference }
        : {}),
      updatedAt: now,
      ...(updates.members !== undefined || updates.config !== undefined
        ? { configUpdatedAt: now }
        : {})
    }
    catalog.projectsById[args.projectId] = nextMeta
    if (raw && typeof updates.displayName === 'string') {
      await this.transport
        .call('project.update', {
          id: args.projectId,
          name: updates.displayName,
          hidden: null,
          icon: null,
          groupName: null
        })
        .catch(() => {})
      this.invalidateWorkspaceIndex()
    }
    await this.persistMultiRepoCatalog()
    return raw
      ? this.buildProjectFromRaw(
          typeof updates.displayName === 'string'
            ? { ...raw, name: updates.displayName, displayName: updates.displayName }
            : raw,
          catalog
        )
      : this.buildStandaloneProject(args.projectId, nextMeta)
  }

  async deleteStandaloneProject(args: { projectId: string }): Promise<Project | null> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const existing = catalog.projectsById[args.projectId]
    if (!existing) {
      return null
    }
    const deleted = this.buildStandaloneProject(args.projectId, existing)
    delete catalog.projectsById[args.projectId]
    await this.persistMultiRepoCatalog()
    return deleted
  }

  async probeMemberPath(args: { path: string }): Promise<{
    path: string
    displayName: string
    kind: 'git' | 'folder'
    gitRemoteIdentity?: { canonicalKey: string; remoteName: string; remoteUrl: string }
  }> {
    return this.transport.call('project.probeMemberPath', { path: args.path })
  }

  async getMultiRepoStatus(args: {
    worktreeId?: string
    workspaceRoot: string
    explicitMembers?: TaskFolderMemberCheckout[]
    discoverNested?: boolean
    maxDepth?: number
    ignoreRelativePaths?: string[]
  }): Promise<MultiRepoWorkspaceStatusSnapshot> {
    return this.transport.call('project.getMultiRepoStatus', {
      workspaceRoot: args.workspaceRoot,
      ...(args.explicitMembers ? { explicitMembers: args.explicitMembers } : {}),
      ...(args.discoverNested !== undefined ? { discoverNested: args.discoverNested } : {}),
      ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
      ...(args.ignoreRelativePaths ? { ignoreRelativePaths: args.ignoreRelativePaths } : {})
    })
  }

  async commitCompanionMember(args: {
    worktreeId: string
    memberRootPath: string
    message: string
    stageAllIfIndexEmpty?: boolean
  }): Promise<{ commitHash: string; committedStagedOnly: boolean }> {
    return this.transport.call('project.commitCompanionMember', {
      memberRootPath: args.memberRootPath,
      message: args.message,
      ...(args.stageAllIfIndexEmpty !== undefined
        ? { stageAllIfIndexEmpty: args.stageAllIfIndexEmpty }
        : {})
    })
  }

  async pushCompanionMember(args: {
    worktreeId: string
    memberRootPath: string
  }): Promise<{ branch: string; remote: string; compareUrl: string | null }> {
    return this.transport.call('project.pushCompanionMember', {
      memberRootPath: args.memberRootPath
    })
  }

  async getCompanionFileDiff(args: {
    worktreeId: string
    memberRootPath: string
    filePath: string
    untracked?: boolean
  }): Promise<{ diff: string }> {
    return this.transport.call('project.getCompanionFileDiff', {
      memberRootPath: args.memberRootPath,
      filePath: args.filePath,
      ...(args.untracked !== undefined ? { untracked: args.untracked } : {})
    })
  }

  async listFolderWorkspaces(force = false): Promise<FolderWorkspace[]> {
    const catalog = await this.ensureMultiRepoCatalogLoaded(force)
    return catalog.folderWorkspaces.map((fw) => ({ ...fw }))
  }

  async getFolderWorkspace(args: { folderWorkspaceId: string }): Promise<FolderWorkspace | null> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const found = catalog.folderWorkspaces.find((fw) => fw.id === args.folderWorkspaceId)
    return found ? { ...found } : null
  }

  async getFolderWorkspacePathStatus(
    args:
      | FolderWorkspacePathStatusRequest
      | { scope?: string; path?: string; folderWorkspaceId?: string; projectGroupId?: string }
  ): Promise<FolderWorkspacePathStatus & { isDirectory: boolean; isGitRepo: boolean }> {
    let targetPath = ''
    if ('path' in args && typeof args.path === 'string' && args.path.trim()) {
      targetPath = args.path.trim()
    } else if (
      'folderWorkspaceId' in args &&
      typeof args.folderWorkspaceId === 'string' &&
      args.folderWorkspaceId.trim()
    ) {
      const fw = await this.getFolderWorkspace({ folderWorkspaceId: args.folderWorkspaceId.trim() })
      targetPath = fw?.folderPath ?? ''
    } else if (
      'projectGroupId' in args &&
      typeof args.projectGroupId === 'string' &&
      args.projectGroupId.trim()
    ) {
      const catalog = await this.ensureMultiRepoCatalogLoaded()
      const group = catalog.projectGroups.find((g) => g.id === args.projectGroupId?.trim())
      targetPath = group?.parentPath ?? ''
    }
    if (!targetPath) {
      return { path: '', exists: false, isDirectory: false, isGitRepo: false, reason: 'missing' }
    }
    try {
      const probed = await this.probeMemberPath({ path: targetPath })
      return {
        path: probed.path || targetPath,
        exists: true,
        isDirectory: true,
        isGitRepo: probed.kind === 'git'
      }
    } catch {
      const listing = await this.transport
        .call('file.browseHostDir', { path: targetPath })
        .catch(() => null)
      const exists = Boolean(listing)
      return {
        path: targetPath,
        exists,
        isDirectory: exists,
        isGitRepo: false,
        ...(exists ? {} : { reason: 'missing' as const })
      }
    }
  }

  async createFolderWorkspace(
    args: Record<string, unknown>
  ): Promise<{ folderWorkspace: FolderWorkspace }> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const projectGroupId = String(args.projectGroupId ?? '').trim()
    const requestedPath = String(args.folderPath ?? args.path ?? args.rootPath ?? '').trim()
    const requestedName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : ''
    const repoIds = Array.isArray(args.repoIds)
      ? args.repoIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : []

    let folderPath = requestedPath
    let anchorProjectId: string | undefined
    const taskFolderMembers: TaskFolderMemberCheckout[] = []

    if (folderPath) {
      const added = (await this.transport.call('project.add', {
        rootPath: folderPath,
        name: requestedName || null,
        icon: null,
        groupName: null
      })) as { project?: RawProject } & RawProject
      const proj = added?.project ?? added
      if (proj?.id) {
        anchorProjectId = proj.id
        folderPath = String(proj.rootPath ?? proj.path ?? folderPath)
      }
    }

    if (repoIds.length > 0) {
      const { projects: rawProjects } = await this.refreshWorkspaceIndex(true)
      const rawById = new Map(rawProjects.map((r) => [r.id, r]))
      if (!anchorProjectId && repoIds[0]) {
        anchorProjectId = repoIds[0]
      }
      if (anchorProjectId && repoIds.length > 1) {
        const companionIds = repoIds.filter((id) => id !== anchorProjectId)
        const multi = (await this.transport.call('workspace.createMultiRepo', {
          anchorProjectId,
          name: requestedName || `workspace-${Date.now()}`,
          memberProjectIds: companionIds
        })) as {
          anchorWorkspace?: RawWorkspace
          companionWorkspaces?: RawWorkspace[]
        }
        if (!folderPath && multi.anchorWorkspace?.path) {
          folderPath = multi.anchorWorkspace.path
        }
        const allWs = [
          ...(multi.anchorWorkspace ? [multi.anchorWorkspace] : []),
          ...(Array.isArray(multi.companionWorkspaces) ? multi.companionWorkspaces : [])
        ]
        for (const ws of allWs) {
          const rawProj = rawById.get(ws.projectId)
          const displayName = String(rawProj?.displayName ?? rawProj?.name ?? ws.name)
          taskFolderMembers.push({
            memberId: `member_${ws.projectId}`,
            displayName,
            kind: 'git',
            sourcePath: String(rawProj?.rootPath ?? rawProj?.path ?? ws.path),
            checkoutPath: ws.path,
            relativePath: basenameFromPath(ws.path) || displayName,
            repoId: ws.projectId,
            branch: ws.branch ?? undefined
          })
        }
      }
      if (taskFolderMembers.length === 0) {
        for (const repoId of repoIds) {
          const rawProj = rawById.get(repoId)
          if (!rawProj) continue
          const srcPath = String(rawProj.rootPath ?? rawProj.path ?? '')
          if (!folderPath && srcPath) folderPath = srcPath
          const displayName = String(rawProj.displayName ?? rawProj.name ?? basenameFromPath(srcPath))
          taskFolderMembers.push({
            memberId: `member_${repoId}`,
            displayName,
            kind: rawProj.kind === 'folder' ? 'folder' : 'git',
            sourcePath: srcPath,
            checkoutPath: srcPath,
            relativePath: basenameFromPath(srcPath) || displayName,
            repoId
          })
        }
      }
    }

    if (!folderPath && projectGroupId) {
      const group = catalog.projectGroups.find((g) => g.id === projectGroupId)
      if (group?.parentPath) {
        folderPath = group.parentPath
      }
    }
    if (!folderPath) {
      throw new Error('Folder path is required to create a folder workspace')
    }

    const now = Date.now()
    const id = `fw_${now}_${Math.random().toString(36).slice(2, 8)}`
    const folderWorkspace: FolderWorkspace = {
      id,
      projectGroupId,
      ...(anchorProjectId ? { projectId: anchorProjectId } : {}),
      ...(taskFolderMembers.length > 0 ? { taskFolderMembers } : {}),
      name: requestedName || basenameFromPath(folderPath),
      folderPath,
      ...(typeof args.connectionId === 'string' || args.connectionId === null
        ? { connectionId: args.connectionId }
        : {}),
      linkedTask: (args.linkedTask as FolderWorkspace['linkedTask']) ?? null,
      comment: typeof args.comment === 'string' ? args.comment : '',
      isArchived: false,
      isUnread: false,
      isPinned: false,
      sortOrder: catalog.folderWorkspaces.length,
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now
    }
    catalog.folderWorkspaces.push(folderWorkspace)
    await this.persistMultiRepoCatalog()
    this.invalidateWorkspaceIndex()
    return { folderWorkspace: { ...folderWorkspace } }
  }

  async updateFolderWorkspace(args: {
    folderWorkspaceId: string
    updates: Record<string, unknown>
  }): Promise<FolderWorkspace | null> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const idx = catalog.folderWorkspaces.findIndex((fw) => fw.id === args.folderWorkspaceId)
    if (idx < 0) return null
    const existing = catalog.folderWorkspaces[idx]!
    const updates = args.updates ?? {}
    const next: FolderWorkspace = {
      ...existing,
      ...(typeof updates.name === 'string' ? { name: updates.name } : {}),
      ...(typeof updates.folderPath === 'string' ? { folderPath: updates.folderPath } : {}),
      ...(updates.linkedTask !== undefined
        ? { linkedTask: updates.linkedTask as FolderWorkspace['linkedTask'] }
        : {}),
      ...(typeof updates.comment === 'string' ? { comment: updates.comment } : {}),
      ...(typeof updates.isArchived === 'boolean' ? { isArchived: updates.isArchived } : {}),
      ...(typeof updates.isUnread === 'boolean' ? { isUnread: updates.isUnread } : {}),
      ...(typeof updates.isPinned === 'boolean' ? { isPinned: updates.isPinned } : {}),
      ...(typeof updates.sortOrder === 'number' ? { sortOrder: updates.sortOrder } : {}),
      ...(typeof updates.manualOrder === 'number' ? { manualOrder: updates.manualOrder } : {}),
      ...(typeof updates.lastActivityAt === 'number'
        ? { lastActivityAt: updates.lastActivityAt }
        : {}),
      updatedAt: Date.now()
    }
    if (updates.deletedAt === null) {
      delete next.deletedAt
    } else if (typeof updates.deletedAt === 'number') {
      next.deletedAt = updates.deletedAt
    }
    catalog.folderWorkspaces[idx] = next
    await this.persistMultiRepoCatalog()
    return { ...next }
  }

  async deleteFolderWorkspace(args: {
    folderWorkspaceId: string
    softDelete?: boolean
  }): Promise<{ deleted: boolean }> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const target = catalog.folderWorkspaces.find((fw) => fw.id === args.folderWorkspaceId)
    if (!target) {
      return { deleted: false }
    }
    const memberWorktrees = (Array.isArray(target.taskFolderMembers) ? target.taskFolderMembers : [])
      .filter((m) => m.checkoutPath && m.checkoutPath !== m.sourcePath)
      .map((m) => ({
        repoPath: m.sourcePath,
        checkoutPath: m.checkoutPath
      }))
    await this.transport.call('workspace.deleteMultiRepo', {
      workspaceId: target.projectId ?? target.id,
      memberWorktrees,
      softDelete: args.softDelete !== false
    })
    catalog.folderWorkspaces = catalog.folderWorkspaces.filter(
      (fw) => fw.id !== args.folderWorkspaceId
    )
    await this.persistMultiRepoCatalog()
    this.invalidateWorkspaceIndex()
    return { deleted: true }
  }

  async addRepoToFolderWorkspace(args: {
    folderWorkspaceId: string
    repoId: string
    branch?: string
    baseRef?: string
  }): Promise<{ member: RepoWorkspaceMember; warning?: string }> {
    const [catalog, { projects }] = await Promise.all([
      this.ensureMultiRepoCatalogLoaded(),
      this.refreshWorkspaceIndex()
    ])
    const idx = catalog.folderWorkspaces.findIndex((fw) => fw.id === args.folderWorkspaceId)
    if (idx < 0) {
      throw new Error(`Folder workspace not found: ${args.folderWorkspaceId}`)
    }
    const raw = projects.find((proj) => proj.id === args.repoId)
    if (!raw) {
      throw new Error(`Repository not found: ${args.repoId}`)
    }
    const fw = catalog.folderWorkspaces[idx]!
    const repoPath = String(raw.rootPath ?? raw.path ?? '')
    const repoName = String(raw.displayName ?? raw.name ?? basenameFromPath(repoPath))
    const defaultBranch = raw.defaultBranch ?? 'main'
    const existingMembers = Array.isArray(fw.taskFolderMembers) ? [...fw.taskFolderMembers] : []
    const existingMember = existingMembers.find((m) => m.repoId === args.repoId)
    if (existingMember) {
      const existingBranch = existingMember.branch ?? defaultBranch
      return {
        member: {
          repo: existingMember.displayName || repoName,
          path: existingMember.checkoutPath || repoPath,
          branch: existingBranch,
          base: defaultBranch
        }
      }
    }
    const created = (await this.transport.call('workspace.addRepoWorktree', {
      parentDir: fw.folderPath,
      repoPath,
      ...(typeof args.branch === 'string' && args.branch.trim() ? { branch: args.branch.trim() } : {}),
      ...(typeof args.baseRef === 'string' && args.baseRef.trim() ? { baseRef: args.baseRef.trim() } : {})
    })) as { checkoutPath?: string; branch?: string; repoPath?: string } | null
    const checkoutPath =
      typeof created?.checkoutPath === 'string' && created.checkoutPath.trim()
        ? created.checkoutPath.trim()
        : ''
    if (!checkoutPath) {
      throw new Error(`workspace.addRepoWorktree did not return a checkout path for ${repoName}`)
    }
    const branch =
      typeof created?.branch === 'string' && created.branch.trim()
        ? created.branch.trim()
        : defaultBranch
    existingMembers.push({
      memberId: `member_${args.repoId}`,
      displayName: repoName,
      kind: raw.kind === 'folder' ? 'folder' : 'git',
      sourcePath: repoPath,
      checkoutPath,
      relativePath: basenameFromPath(checkoutPath) || repoName,
      repoId: args.repoId,
      branch
    })
    catalog.folderWorkspaces[idx] = {
      ...fw,
      taskFolderMembers: existingMembers,
      updatedAt: Date.now()
    }
    await this.persistMultiRepoCatalog()
    this.invalidateWorkspaceIndex()
    return {
      member: {
        repo: repoName,
        path: checkoutPath,
        branch,
        base: defaultBranch
      }
    }
  }

  async removeRepoFromFolderWorkspace(args: {
    folderWorkspaceId: string
    repoId: string
    force?: boolean
  }): Promise<{ member: RepoWorkspaceMember }> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const idx = catalog.folderWorkspaces.findIndex((fw) => fw.id === args.folderWorkspaceId)
    if (idx < 0) {
      throw new Error(`Folder workspace not found: ${args.folderWorkspaceId}`)
    }
    const fw = catalog.folderWorkspaces[idx]!
    const existingMembers = Array.isArray(fw.taskFolderMembers) ? fw.taskFolderMembers : []
    const removed = existingMembers.find((m) => m.repoId === args.repoId)
    if (removed && removed.checkoutPath && removed.checkoutPath !== removed.sourcePath) {
      await this.transport.call('workspace.removeRepoWorktree', {
        repoPath: removed.sourcePath,
        checkoutPath: removed.checkoutPath,
        force: Boolean(args.force)
      })
    }
    catalog.folderWorkspaces[idx] = {
      ...fw,
      taskFolderMembers: existingMembers.filter((m) => m.repoId !== args.repoId),
      updatedAt: Date.now()
    }
    await this.persistMultiRepoCatalog()
    this.invalidateWorkspaceIndex()
    const branch = removed?.branch ?? 'main'
    return {
      member: {
        repo: removed?.displayName ?? args.repoId,
        path: removed?.checkoutPath ?? removed?.sourcePath ?? '',
        branch,
        base: branch
      }
    }
  }

  async updateRepoMetadata(projectId: string, updates: Record<string, unknown>): Promise<Repo> {
    const nameVal =
      typeof updates.displayName === 'string'
        ? updates.displayName
        : typeof updates.name === 'string'
          ? updates.name
          : undefined
    const hasRustFields =
      nameVal !== undefined ||
      typeof updates.hidden === 'boolean' ||
      typeof updates.icon === 'string' ||
      updates.icon === null ||
      typeof updates.groupName === 'string' ||
      updates.groupName === null

    let updatedRaw: RawProject | undefined
    if (hasRustFields) {
      const res = (await this.transport.call('project.update', {
        id: projectId,
        ...(nameVal !== undefined ? { name: nameVal } : {}),
        ...(typeof updates.hidden === 'boolean' ? { hidden: updates.hidden } : {}),
        ...(typeof updates.icon === 'string' || updates.icon === null ? { icon: updates.icon } : {}),
        ...(typeof updates.groupName === 'string' || updates.groupName === null
          ? { groupName: updates.groupName }
          : {})
      })) as RawProject | null
      if (res && typeof res === 'object') {
        updatedRaw = res
      }
    }

    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const currentOverride = catalog.repoOverridesById[projectId] ?? {}
    let catalogDirty = false
    const nextOverride: PersistedRepoOverride = { ...currentOverride }
    if ('hiddenAt' in updates) {
      nextOverride.hiddenAt = typeof updates.hiddenAt === 'number' ? updates.hiddenAt : null
      catalogDirty = true
    }
    if ('projectGroupId' in updates) {
      nextOverride.groupId =
        typeof updates.projectGroupId === 'string' && updates.projectGroupId.trim()
          ? updates.projectGroupId.trim()
          : null
      catalogDirty = true
    }
    if ('projectGroupOrder' in updates) {
      nextOverride.projectGroupOrder =
        typeof updates.projectGroupOrder === 'number' ? updates.projectGroupOrder : null
      catalogDirty = true
    }
    if (updates.kind === 'git' || updates.kind === 'folder') {
      nextOverride.kind = updates.kind
      catalogDirty = true
    }
    if (typeof updates.badgeColor === 'string') {
      nextOverride.badgeColor = updates.badgeColor
      catalogDirty = true
    }
    if ('repoIcon' in updates) {
      nextOverride.repoIcon = (updates.repoIcon as RepoIcon | null | undefined) ?? null
      catalogDirty = true
    }
    if (nameVal !== undefined && catalog.projectsById[projectId]?.displayName !== undefined) {
      catalog.projectsById[projectId] = {
        ...catalog.projectsById[projectId],
        displayName: nameVal,
        updatedAt: Date.now()
      }
      catalogDirty = true
    }
    if (catalogDirty) {
      catalog.repoOverridesById[projectId] = nextOverride
      await this.persistMultiRepoCatalog()
    }

    if (hasRustFields) {
      this.invalidateWorkspaceIndex()
    }
    const { projects } = await this.refreshWorkspaceIndex(hasRustFields)
    const raw =
      updatedRaw ??
      projects.find((proj) => proj.id === projectId) ??
      ({ id: projectId, name: nameVal ?? projectId } as RawProject)
    return this.mapProjectToRepoWithCatalog(raw, catalog)
  }

  async listProjectGroups(force = false): Promise<ProjectGroup[]> {
    const catalog = await this.ensureMultiRepoCatalogLoaded(force)
    return catalog.projectGroups.map((g) => ({ ...g }))
  }

  async createProjectGroup(args: {
    name: string
    parentPath?: string | null
    connectionId?: string | null
    parentGroupId?: string | null
    createdFrom?: ProjectGroup['createdFrom']
  }): Promise<ProjectGroup> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const now = Date.now()
    const maxTabOrder = catalog.projectGroups.reduce((max, g) => Math.max(max, g.tabOrder), -1000)
    const group: ProjectGroup = {
      id: `group_${now}_${Math.random().toString(36).slice(2, 8)}`,
      name: args.name.trim() || 'Group',
      parentPath: args.parentPath ?? null,
      ...(args.connectionId !== undefined ? { connectionId: args.connectionId } : {}),
      parentGroupId: args.parentGroupId ?? null,
      createdFrom: args.createdFrom ?? 'manual',
      tabOrder: maxTabOrder + 1000,
      isCollapsed: false,
      color: null,
      createdAt: now,
      updatedAt: now
    }
    catalog.projectGroups.push(group)
    await this.persistMultiRepoCatalog()
    return { ...group }
  }

  private applyProjectGroupUpdate(group: ProjectGroup, updates: ProjectGroupUpdate): ProjectGroup {
    const next: ProjectGroup = {
      ...group,
      ...(updates.name !== undefined ? { name: updates.name } : {}),
      ...(updates.isCollapsed !== undefined ? { isCollapsed: updates.isCollapsed } : {}),
      ...(updates.tabOrder !== undefined ? { tabOrder: updates.tabOrder } : {}),
      ...(updates.color !== undefined ? { color: updates.color } : {}),
      ...(updates.icon !== undefined ? { icon: updates.icon } : {}),
      ...(updates.hookSettings !== undefined ? { hookSettings: updates.hookSettings } : {}),
      ...(updates.repoWorkspaces !== undefined ? { repoWorkspaces: updates.repoWorkspaces } : {}),
      ...(updates.memberDisplay !== undefined ? { memberDisplay: updates.memberDisplay } : {}),
      updatedAt: Date.now()
    }
    if (updates.rootProjectOrder === null) {
      delete next.rootProjectOrder
    } else if (typeof updates.rootProjectOrder === 'number') {
      next.rootProjectOrder = updates.rootProjectOrder
    }
    return next
  }

  async updateProjectGroup(args: {
    groupId: string
    updates: ProjectGroupUpdate
  }): Promise<ProjectGroup | null> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const idx = catalog.projectGroups.findIndex((g) => g.id === args.groupId)
    if (idx < 0) {
      return null
    }
    const updated = this.applyProjectGroupUpdate(catalog.projectGroups[idx]!, args.updates)
    catalog.projectGroups[idx] = updated
    await this.persistMultiRepoCatalog()
    return { ...updated }
  }

  async updateManyProjectGroups(args: {
    mutations: readonly ProjectGroupMutation[]
  }): Promise<ProjectGroup[] | null> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const updatedGroups: ProjectGroup[] = []
    let changed = false
    for (const { groupId, updates } of args.mutations) {
      const idx = catalog.projectGroups.findIndex((g) => g.id === groupId)
      if (idx < 0) continue
      const updated = this.applyProjectGroupUpdate(catalog.projectGroups[idx]!, updates)
      catalog.projectGroups[idx] = updated
      updatedGroups.push({ ...updated })
      changed = true
    }
    if (changed) {
      await this.persistMultiRepoCatalog()
    }
    return updatedGroups
  }

  async deleteProjectGroup(args: { groupId: string }): Promise<boolean> {
    const catalog = await this.ensureMultiRepoCatalogLoaded()
    const beforeLen = catalog.projectGroups.length
    catalog.projectGroups = catalog.projectGroups
      .filter((g) => g.id !== args.groupId)
      .map((g) => (g.parentGroupId === args.groupId ? { ...g, parentGroupId: null } : g))
    if (catalog.projectGroups.length === beforeLen) {
      return false
    }
    for (const override of Object.values(catalog.repoOverridesById)) {
      if (override.groupId === args.groupId) {
        override.groupId = null
      }
    }
    await this.persistMultiRepoCatalog()
    return true
  }

  async moveProjectToGroup(args: {
    projectId: string
    groupId: string | null
    order?: number
    hostId?: string
  }): Promise<Repo | null> {
    const [{ projects: rawProjects }, catalog] = await Promise.all([
      this.refreshWorkspaceIndex(),
      this.ensureMultiRepoCatalogLoaded()
    ])
    const raw = rawProjects.find((proj) => proj.id === args.projectId)
    if (!raw) {
      return null
    }
    const effectiveGroupId =
      args.groupId && catalog.projectGroups.some((g) => g.id === args.groupId) ? args.groupId : null
    catalog.repoOverridesById[raw.id] = {
      ...(catalog.repoOverridesById[raw.id] ?? {}),
      groupId: effectiveGroupId,
      ...(typeof args.order === 'number' ? { projectGroupOrder: args.order } : {})
    }
    await this.persistMultiRepoCatalog()
    return this.mapProjectToRepoWithCatalog(raw, catalog)
  }

  async upgradeProjectGroupToMultiRepoProject(args: {
    groupId: string
  }): Promise<{ upgraded: boolean; projectId?: string; repoId?: string }> {
    const [{ projects: rawProjects }, catalog] = await Promise.all([
      this.refreshWorkspaceIndex(true),
      this.ensureMultiRepoCatalogLoaded()
    ])
    const group = catalog.projectGroups.find((g) => g.id === args.groupId)
    if (!group || !group.parentPath) {
      return { upgraded: false }
    }
    const added = (await this.transport.call('project.add', {
      rootPath: group.parentPath,
      name: group.name,
      icon: null,
      groupName: null
    })) as { project?: RawProject } & RawProject
    const anchor = added?.project ?? added
    if (!anchor?.id) {
      return { upgraded: false }
    }
    const anchorRootPath = String(anchor.rootPath ?? anchor.path ?? group.parentPath)
    const now = Date.now()
    const members: ProjectMember[] = [
      {
        id: `member_${anchor.id}`,
        displayName: group.name,
        kind: 'folder',
        repoId: anchor.id,
        sourcePath: anchorRootPath
      }
    ]
    const seenPaths = new Set<string>([normalizeWorkspacePath(anchorRootPath)])
    for (const raw of rawProjects) {
      if (catalog.repoOverridesById[raw.id]?.groupId !== args.groupId) continue
      const memberPath = String(raw.rootPath ?? raw.path ?? '')
      const normMember = normalizeWorkspacePath(memberPath)
      if (!memberPath || seenPaths.has(normMember)) continue
      seenPaths.add(normMember)
      members.push({
        id: `member_${raw.id}`,
        displayName: String(raw.displayName ?? raw.name ?? basenameFromPath(memberPath)),
        kind: 'git',
        repoId: raw.id,
        sourcePath: memberPath
      })
      catalog.repoOverridesById[raw.id] = {
        ...(catalog.repoOverridesById[raw.id] ?? {}),
        groupId: null,
        hiddenAt: now
      }
    }
    catalog.projectsById[anchor.id] = {
      ...(catalog.projectsById[anchor.id] ?? { id: anchor.id }),
      id: anchor.id,
      displayName: group.name,
      kind: 'folder',
      members,
      sourceRepoIds: [anchor.id],
      createdAt: catalog.projectsById[anchor.id]?.createdAt ?? now,
      updatedAt: now,
      configUpdatedAt: now
    }
    catalog.repoOverridesById[anchor.id] = {
      ...(catalog.repoOverridesById[anchor.id] ?? {}),
      kind: 'folder'
    }
    catalog.projectGroups = catalog.projectGroups.filter((g) => g.id !== args.groupId)
    await this.persistMultiRepoCatalog()
    this.invalidateWorkspaceIndex()
    return { upgraded: true, projectId: anchor.id, repoId: anchor.id }
  }

  async checkProjectGroupHooks(_args: {
    groupId: string
    background?: boolean
  }): Promise<GroupHookCheckResult> {
    return {
      status: 'ok',
      hasHooks: false,
      hooks: null,
      mayNeedUpdate: false,
      setupRunPolicy: 'ask',
      setupConfig: null
    }
  }

  onNestedScanProgress(
    callback: (data: { scanId: string; scan: NestedRepoScanResult }) => void
  ): () => void {
    this.nestedScanProgressListeners.add(callback)
    return () => {
      this.nestedScanProgressListeners.delete(callback)
    }
  }

  cancelNestedScan(scanId: string): boolean {
    if (!scanId.trim()) return false
    this.cancelledNestedScanIds.add(scanId.trim())
    return true
  }

  async scanNestedRepos(args: {
    path: string
    connectionId?: string
    scanId?: string
    options?: NestedRepoScanOptions | Record<string, unknown>
  }): Promise<NestedRepoScanResult> {
    const scanPath = args.path.trim()
    if (!scanPath) {
      throw new Error('Scan path is required')
    }
    const opts = (args.options ?? {}) as Record<string, unknown>
    const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : undefined
    const maxRepos = typeof opts.maxRepos === 'number' ? opts.maxRepos : undefined
    const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : undefined
    const raw = await this.transport.call<NestedRepoScanResult>('git.scanNestedRepos', {
      path: scanPath,
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(maxRepos !== undefined ? { maxRepos } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    })
    const wasCancelled = Boolean(args.scanId && this.cancelledNestedScanIds.delete(args.scanId))
    const result: NestedRepoScanResult = {
      selectedPath: typeof raw?.selectedPath === 'string' ? raw.selectedPath : scanPath,
      selectedPathKind:
        raw?.selectedPathKind === 'git_repo' ? 'git_repo' : 'non_git_folder',
      repos: Array.isArray(raw?.repos) ? raw.repos : [],
      truncated: Boolean(raw?.truncated),
      timedOut: Boolean(raw?.timedOut),
      stopped: Boolean(raw?.stopped) || wasCancelled,
      durationMs: typeof raw?.durationMs === 'number' ? raw.durationMs : 0,
      maxDepth: typeof raw?.maxDepth === 'number' ? raw.maxDepth : (maxDepth ?? 3),
      maxRepos: typeof raw?.maxRepos === 'number' ? raw.maxRepos : (maxRepos ?? 100),
      timeoutMs:
        typeof raw?.timeoutMs === 'number' || raw?.timeoutMs === null
          ? raw.timeoutMs
          : (timeoutMs ?? null)
    }
    if (args.scanId && this.nestedScanProgressListeners.size > 0) {
      for (const listener of this.nestedScanProgressListeners) {
        try {
          listener({ scanId: args.scanId, scan: result })
        } catch {
          // Listener errors must not break scan completion.
        }
      }
    }
    return result
  }

  async importNestedRepos(args: {
    parentPath: string
    groupName: string
    projectPaths: string[]
    connectionId?: string
    scanId?: string
    mode: ProjectGroupImportMode
  }): Promise<ProjectGroupImportResult> {
    const [catalog, { projects: existingRaw }] = await Promise.all([
      this.ensureMultiRepoCatalogLoaded(),
      this.refreshWorkspaceIndex(true)
    ])
    const existingByPath = new Map<string, RawProject>()
    const existingIds = new Set<string>()
    for (const proj of existingRaw) {
      existingIds.add(proj.id)
      const p = String(proj.rootPath ?? proj.path ?? '')
      if (p) {
        existingByPath.set(normalizeWorkspacePath(p), proj)
      }
    }

    const dedupedChildPaths: string[] = []
    const seenInputPaths = new Set<string>()
    for (const rawPath of args.projectPaths) {
      const trimmed = rawPath.trim()
      if (!trimmed) continue
      const norm = normalizeWorkspacePath(trimmed)
      if (seenInputPaths.has(norm)) continue
      seenInputPaths.add(norm)
      dedupedChildPaths.push(trimmed)
    }

    const registerProject = async (
      rootPath: string,
      name: string | null
    ): Promise<RawProject> => {
      const added = (await this.transport.call('project.add', {
        rootPath,
        name,
        icon: null,
        groupName: null
      })) as ({ project?: RawProject } & RawProject) | null
      const proj = added?.project ?? added
      if (!proj || typeof proj.id !== 'string' || !proj.id) {
        throw new Error(`Failed to register project at ${rootPath}`)
      }
      return proj
    }

    const now = Date.now()

    if (args.mode === 'project') {
      const parentPath = args.parentPath.trim()
      const normParent = normalizeWorkspacePath(parentPath)
      const anchorExistedBefore = existingByPath.has(normParent)
      const anchorDisplayName = args.groupName.trim() || basenameFromPath(parentPath)
      let anchorProject: RawProject
      try {
        anchorProject = await registerProject(parentPath, anchorDisplayName)
      } catch (e) {
        return {
          projects: [
            {
              path: parentPath,
              status: 'failed',
              error: e instanceof Error ? e.message : String(e),
              errorCode: 'import_failed'
            }
          ],
          importedCount: 0,
          alreadyKnownCount: 0,
          failedCount: 1
        }
      }

      const anchorRootPath = String(anchorProject.rootPath ?? anchorProject.path ?? parentPath)
      const members: ProjectMember[] = [
        {
          id: `member_${anchorProject.id}`,
          displayName: anchorDisplayName,
          kind: 'folder',
          repoId: anchorProject.id,
          sourcePath: anchorRootPath
        }
      ]
      const seenMemberPaths = new Set<string>([normalizeWorkspacePath(anchorRootPath)])
      const failedEntries: ProjectGroupImportProjectResult[] = []

      for (const childPath of dedupedChildPaths) {
        const normChild = normalizeWorkspacePath(childPath)
        if (seenMemberPaths.has(normChild)) continue
        const childExistedBefore = existingByPath.has(normChild)
        try {
          const childProject = await registerProject(childPath, null)
          const childRootPath = String(childProject.rootPath ?? childProject.path ?? childPath)
          const normChildRoot = normalizeWorkspacePath(childRootPath)
          if (seenMemberPaths.has(normChildRoot)) continue
          seenMemberPaths.add(normChild)
          seenMemberPaths.add(normChildRoot)
          const wasKnown = childExistedBefore || existingIds.has(childProject.id)
          if (!wasKnown) {
            catalog.repoOverridesById[childProject.id] = {
              ...(catalog.repoOverridesById[childProject.id] ?? {}),
              hiddenAt: now,
              kind: 'git'
            }
          }
          const childDisplayName =
            String(childProject.displayName ?? childProject.name ?? '').trim() ||
            basenameFromPath(childRootPath)
          members.push({
            id: `member_${childProject.id}`,
            displayName: childDisplayName,
            kind: 'git',
            repoId: childProject.id,
            sourcePath: childRootPath
          })
        } catch (e) {
          failedEntries.push({
            path: childPath,
            status: 'failed',
            error: e instanceof Error ? e.message : String(e),
            errorCode: 'import_failed'
          })
        }
      }

      const existingMeta = catalog.projectsById[anchorProject.id]
      catalog.projectsById[anchorProject.id] = {
        ...(existingMeta ?? { id: anchorProject.id }),
        id: anchorProject.id,
        displayName: anchorDisplayName,
        badgeColor: existingMeta?.badgeColor ?? '#D9531E',
        kind: 'folder',
        members,
        sourceRepoIds: [anchorProject.id],
        createdAt: existingMeta?.createdAt ?? anchorProject.createdAtMs ?? now,
        updatedAt: now,
        configUpdatedAt: now
      }
      catalog.repoOverridesById[anchorProject.id] = {
        ...(catalog.repoOverridesById[anchorProject.id] ?? {}),
        kind: 'folder'
      }
      await this.persistMultiRepoCatalog()
      this.invalidateWorkspaceIndex()

      const anchorResult: ProjectGroupImportProjectResult = {
        path: anchorRootPath,
        projectId: anchorProject.id,
        status: anchorExistedBefore ? 'already-known' : 'imported'
      }
      return {
        projects: [anchorResult, ...failedEntries],
        importedCount: anchorExistedBefore ? 0 : 1,
        alreadyKnownCount: anchorExistedBefore ? 1 : 0,
        failedCount: failedEntries.length
      }
    }

    if (args.mode === 'group') {
      const parentPath = args.parentPath.trim()
      const normParent = parentPath ? normalizeWorkspacePath(parentPath) : ''
      const groupName = args.groupName.trim() || basenameFromPath(parentPath) || 'Group'
      const existingIdx = normParent
        ? catalog.projectGroups.findIndex(
            (g) =>
              g.parentPath !== null &&
              normalizeWorkspacePath(g.parentPath) === normParent &&
              (g.connectionId ?? null) === (args.connectionId ?? null)
          )
        : -1
      const maxTabOrder = catalog.projectGroups.reduce((max, g) => Math.max(max, g.tabOrder), -1000)
      const group: ProjectGroup =
        existingIdx >= 0
          ? {
              ...catalog.projectGroups[existingIdx]!,
              name: groupName,
              updatedAt: now
            }
          : {
              id: `group_${now}_${Math.random().toString(36).slice(2, 8)}`,
              name: groupName,
              parentPath: parentPath || null,
              ...(args.connectionId !== undefined ? { connectionId: args.connectionId } : {}),
              parentGroupId: null,
              createdFrom: 'folder-scan',
              tabOrder: maxTabOrder + 1000,
              isCollapsed: false,
              color: null,
              createdAt: now,
              updatedAt: now
            }
      if (existingIdx >= 0) {
        catalog.projectGroups[existingIdx] = group
      } else {
        catalog.projectGroups.push(group)
      }

      const results: ProjectGroupImportProjectResult[] = []
      let importedCount = 0
      let alreadyKnownCount = 0
      let failedCount = 0
      for (const childPath of dedupedChildPaths) {
        const normChild = normalizeWorkspacePath(childPath)
        const existedBefore = existingByPath.has(normChild)
        try {
          const childProject = await registerProject(childPath, null)
          const wasKnown = existedBefore || existingIds.has(childProject.id)
          catalog.repoOverridesById[childProject.id] = {
            ...(catalog.repoOverridesById[childProject.id] ?? {}),
            groupId: group.id
          }
          results.push({
            path: String(childProject.rootPath ?? childProject.path ?? childPath),
            projectId: childProject.id,
            status: wasKnown ? 'already-known' : 'imported'
          })
          if (wasKnown) {
            alreadyKnownCount += 1
          } else {
            importedCount += 1
          }
        } catch (e) {
          failedCount += 1
          results.push({
            path: childPath,
            status: 'failed',
            error: e instanceof Error ? e.message : String(e),
            errorCode: 'import_failed'
          })
        }
      }
      await this.persistMultiRepoCatalog()
      this.invalidateWorkspaceIndex()
      return {
        group: { ...group },
        projects: results,
        importedCount,
        alreadyKnownCount,
        failedCount
      }
    }

    // mode === 'separate'
    const results: ProjectGroupImportProjectResult[] = []
    let importedCount = 0
    let alreadyKnownCount = 0
    let failedCount = 0
    for (const childPath of dedupedChildPaths) {
      const normChild = normalizeWorkspacePath(childPath)
      const existedBefore = existingByPath.has(normChild)
      try {
        const childProject = await registerProject(childPath, null)
        const wasKnown = existedBefore || existingIds.has(childProject.id)
        results.push({
          path: String(childProject.rootPath ?? childProject.path ?? childPath),
          projectId: childProject.id,
          status: wasKnown ? 'already-known' : 'imported'
        })
        if (wasKnown) {
          alreadyKnownCount += 1
        } else {
          importedCount += 1
        }
      } catch (e) {
        failedCount += 1
        results.push({
          path: childPath,
          status: 'failed',
          error: e instanceof Error ? e.message : String(e),
          errorCode: 'import_failed'
        })
      }
    }
    this.invalidateWorkspaceIndex()
    return {
      projects: results,
      importedCount,
      alreadyKnownCount,
      failedCount
    }
  }
}
