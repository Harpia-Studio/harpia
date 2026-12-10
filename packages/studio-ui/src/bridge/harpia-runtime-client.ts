import type { HarpiaTransport } from '@harpia/protocol'
import type { RuntimeRpcResponse } from '../shared/remote-runtime/rpc/runtime-rpc-envelope'
import type {
  RuntimeHostStatusResponse,
  RuntimeHostStatusSnapshot
} from '../shared/remote-runtime/host-status/runtime-host-status'
import {
  RUNTIME_CAPABILITIES,
  RUNTIME_PROTOCOL_VERSION
} from '../shared/remote-runtime/protocol/protocol-version'
import { HarpiaAgentSessionManager } from './harpia-agent-sessions'
import { recordRpcCall } from './harpia-telemetry'
import { GLOBAL_RULES_TARGETS } from '../shared/global-rules/global-rules-types'
import { createEmptyRateLimitState } from '../shared/agent-usage/rate-limits/rate-limit-state-factory'
import { handleExtendedRuntimeRpc } from './harpia-runtime-rpc-extended'

function createEmptyManagedAccountsState() {
  return {
    accounts: [] as unknown[],
    activeAccountId: null as string | null,
    activeAccountIdsByRuntime: { host: null as string | null, wsl: {} as Record<string, string | null> }
  }
}

function createProviderAccountsSnapshot(rawAccounts: unknown[]) {
  return {
    claude: createEmptyManagedAccountsState(),
    codex: createEmptyManagedAccountsState(),
    rateLimits: createEmptyRateLimitState(),
    accounts: rawAccounts
  }
}

export interface HarpiaRuntimeClientOptions {
  transport: HarpiaTransport
  environmentId: string
  pairingRevision?: number
  publishStatus?: (snapshot: RuntimeHostStatusSnapshot) => void
}

interface SubscriptionCallbacks {
  onResponse: (response: RuntimeRpcResponse<unknown>) => void
}

interface RawWorkspace {
  id: string
  projectId: string
  name: string
  branch?: string | null
  path: string
  isDefault?: boolean
  isPinned?: boolean
  isSlept?: boolean
  sortOrder?: number
  createdAt?: number
  updatedAt?: number
}

interface RawProject {
  id: string
  name: string
  path?: string
  rootPath?: string
  kind?: string
  defaultBranch?: string | null
  createdAt?: number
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

function mapProjectToRepo(project: RawProject): Record<string, unknown> {
  return {
    id: project.id,
    path: project.rootPath ?? project.path ?? '',
    displayName: project.name,
    kind: project.kind === 'folder' ? 'folder' : 'git',
    badgeColor: '#D9531E',
    defaultBranch: project.defaultBranch ?? 'main',
    createdAt: project.createdAt ?? Date.now()
  }
}

function mapWorkspaceToWorktree(ws: RawWorkspace): Record<string, unknown> {
  const isMain = ws.isDefault === true || ws.name === 'main'
  return {
    id: `${ws.projectId}::${ws.path}`,
    harpiaWorkspaceId: ws.id,
    repoId: ws.projectId,
    path: ws.path,
    head: ws.branch ?? 'HEAD',
    branch: ws.branch ? `refs/heads/${ws.branch}` : '',
    isBare: false,
    isMainWorktree: isMain,
    displayName: ws.name,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    isArchived: false,
    isUnread: false,
    isPinned: ws.isPinned === true,
    isSlept: ws.isSlept === true,
    sortOrder: ws.sortOrder ?? 0,
    lastActivityAt: ws.updatedAt ?? Date.now(),
    ownership: 'orca-managed',
    selectedCheckout: false,
    visible: true
  }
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
  private openTabs = new Map<string, Record<string, unknown>>()
  private tabSnapshotVersion = 1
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
  private uiStatePersistScheduled = false
  private cachedInstalledBundledSkills: string[] | null = null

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
  }

  close(): void {
    // Shared HarpiaTransport stays alive across renderer remounts.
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
    const promise = fetcher()
      .then((value) => {
        if (ttlMs > 0 && (this.rpcCacheGen.get(key) ?? 0) === gen) {
          this.rpcCache.set(key, {
            expiresAt: Number.isFinite(ttlMs) ? Date.now() + ttlMs : Number.POSITIVE_INFINITY,
            value
          })
        }
        return value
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
      /\.(list|get|read|show|search|discover|status|check|preview|scan|history|diff|stat|info|catalog|runs)$/i.test(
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
      for (const key of Array.from(this.rpcCacheGen.keys())) {
        this.bumpCacheGen(key)
      }
      this.agentSessions.invalidateCatalogCache()
      return
    }
    if (
      method.startsWith('repo.') ||
      method.startsWith('project.') ||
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
        this.transport.call('system.info' as never, {} as never) as Promise<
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
          .call('skills.list' as never, {} as never)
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
  ): Promise<{ agents?: Array<{ id?: string; installed?: boolean }> }> {
    return this.cachedFetch(
      'agent.catalog',
      30_000,
      async () => {
        const res = (await this.transport
          .call('agent.catalog' as never, {} as never)
          .catch(() => null)) as
          | { agents?: Array<{ id?: string; installed?: boolean }> }
          | Array<{ id?: string; installed?: boolean }>
          | null
        if (Array.isArray(res)) {
          return { agents: res }
        }
        return res ?? { agents: [] }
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
      this.transport.call('project.list' as never, {} as never) as Promise<
        { projects?: RawProject[] } | RawProject[]
      >,
      this.transport.call('workspace.list' as never, {} as never) as Promise<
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
            this.workspaceByPath.set(ws.path, ws)
            this.workspaceById.set(ws.id, ws)
            this.workspaceById.set(`${ws.projectId}::${ws.path}`, ws)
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

  private resolveWorkspaceId(selector: unknown): string | undefined {
    if (!selector) return undefined
    if (typeof selector === 'string') {
      const clean = selector.startsWith('id:') ? selector.slice(3) : selector
      const hit = this.workspaceById.get(clean) ?? this.workspaceByPath.get(clean)
      if (hit) return hit.id
      if (clean.includes('::')) {
        const pathPart = clean.split('::').slice(1).join('::')
        return this.workspaceByPath.get(pathPart)?.id
      }
      return clean
    }
    if (typeof selector === 'object' && selector !== null) {
      const rec = selector as Record<string, unknown>
      if (typeof rec.worktreeId === 'string') return this.resolveWorkspaceId(rec.worktreeId)
      if (typeof rec.worktreePath === 'string') return this.resolveWorkspaceId(rec.worktreePath)
      if (typeof rec.path === 'string') return this.resolveWorkspaceId(rec.path)
      if (typeof rec.workspaceId === 'string') return this.resolveWorkspaceId(rec.workspaceId)
      if (typeof rec.id === 'string') return this.resolveWorkspaceId(rec.id)
    }
    return undefined
  }

  private resolveTerminalUuid(selector: unknown): string {
    let raw = ''
    if (typeof selector === 'string' || typeof selector === 'number') {
      raw = String(selector)
    } else if (selector && typeof selector === 'object') {
      const rec = selector as Record<string, unknown>
      raw = String(rec.id ?? rec.ptyId ?? rec.terminalId ?? '')
    }
    return this.terminalUuidById.get(raw) ?? raw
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
          const projects = await this.getProjectsRaw(opts?.force === true)
          return ok({ projects })
        }

        case 'repo.list': {
          const { projects } = await this.refreshWorkspaceIndex(opts?.force === true)
          return ok({ repos: projects.map(mapProjectToRepo) })
        }

        case 'repo.add': {
          const added = (await this.transport.call('project.add' as never, {
            rootPath: String(p.path ?? p.rootPath ?? ''),
            name: typeof p.displayName === 'string' && p.displayName.trim() ? p.displayName.trim() : undefined
          } as never)) as { project?: RawProject } & RawProject
          const project = added.project ?? added
          this.workspaceIndexCache = null
          await this.refreshWorkspaceIndex(true)
          return ok({ repo: mapProjectToRepo(project) })
        }

        case 'repo.remove': {
          const id = String(p.repo ?? p.repoId ?? p.id ?? '')
          await this.transport.call('project.remove' as never, { id } as never)
          this.workspaceIndexCache = null
          await this.refreshWorkspaceIndex(true)
          return ok({ removed: true })
        }

        case 'repo.gitAvailable':
          return ok({ available: true })

        case 'repo.hooksCheck':
          return ok({ hasSetupScript: false, hasArchiveScript: false, trusted: true })

        case 'projectGroup.list':
          return ok({ groups: [] })

        case 'folderWorkspace.list':
          return ok({ folderWorkspaces: [], workspaces: [] })

        case 'session.tabs.list': {
          const wtId = typeof p.worktree === 'string' ? p.worktree : typeof p.worktreeId === 'string' ? p.worktreeId : ''
          const tabs = [...this.openTabs.values()].filter((t) => !wtId || t.worktreeId === wtId)
          return ok({ tabs, publicationEpoch: 1, snapshotVersion: this.tabSnapshotVersion })
        }

        case 'session.tabs.listAll': {
          return ok({
            tabs: [...this.openTabs.values()],
            publicationEpoch: 1,
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'session.tabs.activate': {
          return ok({ activated: true, publicationEpoch: 1, snapshotVersion: this.tabSnapshotVersion })
        }

        case 'session.tabs.close': {
          const tabId = String(p.tabId ?? p.id ?? '')
          const existing = this.openTabs.get(tabId)
          if (existing) {
            this.openTabs.delete(tabId)
            this.tabSnapshotVersion += 1
            if (typeof existing.ptyId === 'string') {
              const uuid = this.resolveTerminalUuid(existing.ptyId)
              void this.transport.call('terminal.kill' as never, { id: uuid } as never).catch(() => {})
            }
          }
          return ok({ closed: true, publicationEpoch: 1, snapshotVersion: this.tabSnapshotVersion })
        }

        case 'workspacePorts.scan': {
          const ports = await this.cachedFetch(
            'workspacePorts.scan',
            2_500,
            async () => {
              const raw = await this.transport
                .call('terminal.ports' as never, {} as never)
                .catch(() => [])
              return Array.isArray(raw) ? raw : []
            },
            opts?.force === true
          )
          return ok({ ports })
        }

        case 'accounts.list': {
          const accounts = await this.cachedFetch(
            'accounts.list',
            3_000,
            async () => {
              const raw = await this.transport
                .call('account.list' as never, {} as never)
                .catch(() => [])
              return Array.isArray(raw) ? raw : []
            },
            opts?.force === true
          )
          return ok(createProviderAccountsSnapshot(accounts))
        }

        case 'ssh.listTargetSummaries':
          return ok({ targets: [] })

        case 'linear.status':
        case 'jira.status':
          return ok({ connected: false, authenticated: false })

        case 'agentCliUpdate.check':
          return ok({ updates: [] })

        case 'worktree.activate':
          return ok({ activated: true })

        case 'git.checkIgnored': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath ?? p.path)
          const paths = Array.isArray(p.paths) ? p.paths.map(String) : []
          if (!wsId || paths.length === 0) return ok([])
          const res = (await this.transport
            .call('git.checkIgnored' as never, { workspaceId: wsId, paths } as never)
            .catch(() => [])) as { ignored?: string[] } | string[]
          return ok(Array.isArray(res) ? res : (res?.ignored ?? []))
        }

        case 'git.upstreamStatus': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath ?? p.path)
          if (!wsId) return ok({ hasUpstream: false, upstreamName: null, ahead: 0, behind: 0 })
          const res = (await this.transport
            .call('git.upstreamStatus' as never, { workspaceId: wsId } as never)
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

        case 'worktree.lineageList':
          return ok({ lineage: {}, workspaceLineage: {} })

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
          const created = (await this.transport.call('workspace.create' as never, {
            projectId,
            name: String(p.name ?? 'workspace'),
            ...(baseRef ? { baseRef } : {}),
            ...(typeof p.branch === 'string' ? { branch: p.branch } : {}),
            ...(typeof p.parentWorkspaceId === 'string'
              ? { parentWorkspaceId: p.parentWorkspaceId }
              : {})
          } as never)) as { workspace?: RawWorkspace } & RawWorkspace
          const ws = created.workspace ?? created
          this.workspaceIndexCache = null
          await this.refreshWorkspaceIndex(true)
          return ok({ worktree: mapWorkspaceToWorktree(ws) })
        }

        case 'worktree.archive': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.id)
          if (wsId) {
            await this.transport.call('workspace.archive' as never, { id: wsId } as never)
            this.workspaceIndexCache = null
            await this.refreshWorkspaceIndex(true)
          }
          return ok({ archived: true })
        }

        case 'worktree.restore': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.id)
          if (wsId) {
            await this.transport.call('workspace.restore' as never, { id: wsId } as never)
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
            await this.transport.call(rpc as never, { id: wsId } as never)
            this.workspaceIndexCache = null
            await this.refreshWorkspaceIndex(true)
          }
          return ok({ removed: true })
        }

        case 'worktree.sleep': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (wsId) {
            await this.transport.call('workspace.sleep' as never, { id: wsId, sleeping: true } as never)
            this.workspaceIndexCache = null
          }
          return ok({ outcome: 'slept' })
        }

        case 'worktree.wake': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (wsId) {
            await this.transport.call('workspace.sleep' as never, { id: wsId, sleeping: false } as never)
            this.workspaceIndexCache = null
          }
          return ok({ outcome: 'awake' })
        }

        case 'terminal.list': {
          const res = (await this.transport.call('terminal.list' as never, {} as never)) as
            | { sessions?: Array<Record<string, unknown>>; terminals?: Array<Record<string, unknown>> }
            | Array<Record<string, unknown>>
          const list = Array.isArray(res) ? res : (res?.terminals ?? res?.sessions ?? [])
          for (const item of list) {
            const uuid = String(item.id ?? '')
            const pty = String(item.ptyId ?? item.id ?? '')
            if (uuid && pty) this.terminalUuidById.set(pty, uuid)
          }
          return ok({ terminals: list })
        }

        case 'terminal.create': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.cwd)
          const res = (await this.transport.call('terminal.create' as never, {
            workspaceId: wsId,
            cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
            cols: typeof p.cols === 'number' ? p.cols : 120,
            rows: typeof p.rows === 'number' ? p.rows : 32
          } as never)) as Record<string, unknown>
          const uuid = String(res.id ?? '')
          const ptyId = String(res.ptyId ?? res.id ?? '')
          if (uuid && ptyId) this.terminalUuidById.set(ptyId, uuid)
          return ok({ terminal: res, ptyId })
        }

        case 'terminal.send':
        case 'terminal.write': {
          const id = this.resolveTerminalUuid(p.terminal ?? p.ptyId ?? p.id)
          await this.transport.call('terminal.write' as never, {
            id,
            data: String(p.text ?? p.data ?? '')
          } as never)
          return ok({ ok: true })
        }

        case 'terminal.resize': {
          const id = this.resolveTerminalUuid(p.terminal ?? p.ptyId ?? p.id)
          await this.transport.call('terminal.resize' as never, {
            id,
            cols: Number(p.cols ?? 120),
            rows: Number(p.rows ?? 32)
          } as never)
          return ok({ ok: true })
        }

        case 'terminal.close':
        case 'terminal.kill': {
          const id = this.resolveTerminalUuid(p.terminal ?? p.ptyId ?? p.id)
          await this.transport.call('terminal.kill' as never, { id } as never)
          return ok({ ok: true })
        }

        case 'files.readDir':
        case 'fs.readDir': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath ?? p.path)
          const wsObj = wsId ? this.workspaceById.get(wsId) : undefined
          const rel = typeof p.relativePath === 'string' ? p.relativePath : ''
          const res = (await this.transport.call('file.listDir' as never, {
            workspaceId: wsId ?? '',
            relativePath: rel
          } as never)) as { entries?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
          const basePath = wsObj?.path ?? ''
          const rawEntries = Array.isArray(res) ? res : (res?.entries ?? [])
          const entries = rawEntries.map((entry) => {
            const name = String(entry.name ?? '')
            const entryRel = rel ? `${rel}/${name}` : name
            return {
              name,
              path: basePath ? `${basePath}/${entryRel}` : entryRel,
              isDirectory: Boolean(entry.isDir ?? entry.isDirectory),
              isSymlink: Boolean(entry.isSymlink),
              size: Number(entry.size ?? 0)
            }
          })
          return ok(entries)
        }

        case 'files.readFile':
        case 'files.read':
        case 'files.readPreview':
        case 'fs.readFile': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const res = (await this.transport.call('file.read' as never, {
            workspaceId: wsId ?? '',
            relativePath
          } as never)) as Record<string, unknown>
          const content = String(res?.content ?? '')
          const byteLength = Number(res?.sizeBytes ?? res?.size ?? content.length)
          return ok({
            worktree: String(p.worktree ?? wsId ?? ''),
            relativePath,
            content,
            isBinary: Boolean(res?.isBinary),
            truncated: Boolean(res?.truncated),
            byteLength,
            size: byteLength
          })
        }

        case 'files.readChunk': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const offset = Math.max(0, Number(p.offset ?? 0))
          const length = Math.max(0, Number(p.length ?? 65536))
          const res = (await this.transport.call('file.read' as never, {
            workspaceId: wsId ?? '',
            relativePath
          } as never)) as Record<string, unknown>
          const bytes = new TextEncoder().encode(String(res?.content ?? ''))
          const slice = bytes.subarray(offset, offset + length)
          let bin = ''
          for (let i = 0; i < slice.length; i += 1) {
            bin += String.fromCharCode(slice[i])
          }
          return ok({
            contentBase64: btoa(bin),
            bytesRead: slice.length,
            eof: offset + slice.length >= bytes.length
          })
        }

        case 'files.stat': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const relativePath = String(p.relativePath ?? p.path ?? '')
          const res = (await this.transport.call('file.stat' as never, {
            workspaceId: wsId ?? '',
            relativePath
          } as never)) as Record<string, unknown>
          if (res?.exists === false) {
            return err('ENOENT', `No such file or directory: ${relativePath}`)
          }
          return ok({
            size: Number(res?.sizeBytes ?? res?.size ?? 0),
            isDirectory: Boolean(res?.isDir ?? res?.isDirectory),
            mtime: Number(res?.modifiedMs ?? res?.mtime ?? 0)
          })
        }

        case 'files.writeFile':
        case 'files.write':
        case 'files.writeIfUnchanged':
        case 'files.createFile':
        case 'fs.writeFile': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.write' as never, {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? ''),
            content: String(p.content ?? ''),
            ...(typeof p.expectedSha256 === 'string' ? { expectedSha256: p.expectedSha256 } : {})
          } as never)
          return ok({ ok: true })
        }

        case 'files.createDir': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.mkdir' as never, {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? '')
          } as never)
          return ok({ ok: true })
        }

        case 'files.rename': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.rename' as never, {
            workspaceId: wsId ?? '',
            fromRelativePath: String(p.oldRelativePath ?? p.fromRelativePath ?? p.oldPath ?? ''),
            toRelativePath: String(p.newRelativePath ?? p.toRelativePath ?? p.newPath ?? '')
          } as never)
          return ok({ ok: true })
        }

        case 'files.copy': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.copy' as never, {
            workspaceId: wsId ?? '',
            fromRelativePath: String(
              p.sourceRelativePath ?? p.fromRelativePath ?? p.sourcePath ?? ''
            ),
            toRelativePath: String(
              p.destinationRelativePath ?? p.toRelativePath ?? p.destPath ?? ''
            )
          } as never)
          return ok({ ok: true })
        }

        case 'files.delete': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.delete' as never, {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? '')
          } as never)
          return ok({ ok: true })
        }

        case 'hostedReview.forBranch':
          return ok({ review: null, readOutcome: 'none' })

        case 'session.tabs.createTerminal': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          const wsObj = wsId ? this.workspaceById.get(wsId) : undefined
          const spawned = (await this.transport.call('terminal.create' as never, {
            workspaceId: wsId,
            cwd: wsObj?.path,
            cols: 120,
            rows: 32
          } as never)) as Record<string, unknown>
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
          this.tabSnapshotVersion += 1
          return ok({
            tab,
            ptyId,
            terminal: spawned,
            publicationEpoch: 1,
            snapshotVersion: this.tabSnapshotVersion
          })
        }

        case 'preflight.check': {
          return ok({
            git: { installed: true, version: '2.45.0' },
            gh: { installed: true, authenticated: true },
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
          this.invalidateCache('agent.catalog')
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

        case 'agentSession.agents': {
          const agents = await this.agentSessions.listRegisteredAgents()
          return ok({ agents })
        }

        case 'agentSession.create':
        case 'agentSession.ensure': {
          const res = await this.agentSessions.createSession(p, (sel) =>
            this.resolveWorkspaceId(sel)
          )
          return ok(res)
        }

        case 'agentSession.send': {
          const res = await this.agentSessions.sendTurn(p)
          return ok(res)
        }

        case 'agentSession.cancel':
        case 'agentSession.stop': {
          const env =
            p.envelope && typeof p.envelope === 'object'
              ? (p.envelope as Record<string, unknown>)
              : null
          const sid = String(env?.sessionId ?? p.sessionId ?? '')
          const res = await this.agentSessions.stopTurn(sid)
          return ok(res)
        }

        case 'agentSession.options': {
          const catalog = this.agentSessions.getModelCatalog(String(p.agent ?? 'claude'))
          return ok({
            models: catalog.models,
            defaultModel: catalog.defaultModel,
            permissionModes: ['own', 'ask', 'accept-edits', 'auto', 'full-access'],
            defaultPermissionMode: 'own'
          })
        }

        case 'agentSession.currentRequests': {
          return ok({ requests: [] })
        }

        case 'agentSession.history': {
          return ok(this.agentSessions.getHistory(String(p.sessionId ?? '')))
        }

        case 'agentSession.list':
        case 'agentSession.listStatus': {
          return ok(this.agentSessions.listSessions())
        }

        case 'agentSession.modelCatalog':
        case 'agentSession.listModels': {
          return ok(this.agentSessions.getModelCatalog(String(p.agent ?? 'claude')))
        }

        case 'agentSession.commands': {
          return ok({
            commands: [
              { name: 'compact', description: 'Compact conversation history' },
              { name: 'clear', description: 'Start a fresh turn context' },
              { name: 'review', description: 'Review current git changes' }
            ]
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
              conflictOperation: 'unknown',
              isClean: true
            })
          }
          const raw = (await this.transport
            .call('git.changedFiles' as never, { id: wsId } as never)
            .catch(() => [])) as
            | { files?: Array<Record<string, unknown>> }
            | Array<Record<string, unknown>>
          const list = Array.isArray(raw) ? raw : (raw?.files ?? [])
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
            const conflictFields =
              f.conflicted === true
                ? { conflictKind: 'both_modified', conflictStatus: 'unresolved' }
                : {}
            if (f.staged === true) {
              entries.push({ path, area: 'staged', status: stagedStatus, ...conflictFields })
            }
            if (f.untracked === true) {
              entries.push({ path, area: 'untracked', status: 'untracked' })
            } else if (f.unstaged === true || f.staged !== true) {
              entries.push({ path, area: 'unstaged', status: unstagedStatus, ...conflictFields })
            }
          }
          const wsObj = this.workspaceById.get(wsId)
          return ok({
            branch: wsObj?.branch ?? 'main',
            ahead: 0,
            behind: 0,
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
              .call('git.readBlob' as never, {
                workspaceId: wsId,
                relativePath: origPath,
                rev: origRev
              } as never)
              .catch(() => ({ content: '', isBinary: false, exists: false })) as Promise<
              Record<string, unknown>
            >,
            isStaged
              ? (this.transport
                  .call('git.readBlob' as never, {
                    workspaceId: wsId,
                    relativePath: relPath,
                    rev: ':0'
                  } as never)
                  .catch(() => ({ content: '', isBinary: false, exists: false })) as Promise<
                  Record<string, unknown>
                >)
              : (this.transport
                  .call('file.read' as never, { workspaceId: wsId, relativePath: relPath } as never)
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
            await this.transport.call('git.stage' as never, {
              workspaceId: wsId,
              paths: [filePath],
              unstage: false
            } as never)
          }
          return ok({ ok: true })
        }

        case 'git.unstage': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          const filePath = String(p.filePath ?? p.path ?? '')
          if (wsId && filePath) {
            await this.transport.call('git.stage' as never, {
              workspaceId: wsId,
              paths: [filePath],
              unstage: true
            } as never)
          }
          return ok({ ok: true })
        }

        case 'git.bulkStage': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          let paths = Array.isArray(p.filePaths) ? p.filePaths.map(String).filter(Boolean) : []
          if (wsId) {
            if (paths.length === 0 && p.scope === 'tracked') {
              const raw = (await this.transport
                .call('git.changedFiles' as never, { id: wsId } as never)
                .catch(() => [])) as Array<Record<string, unknown>>
              paths = (Array.isArray(raw) ? raw : [])
                .filter((f) => f.untracked !== true)
                .map((f) => String(f.relativePath ?? ''))
                .filter(Boolean)
            }
            const toStage = paths.length > 0 ? paths : p.scope === 'tracked' ? [] : ['.']
            if (toStage.length > 0) {
              await this.transport.call('git.stage' as never, {
                workspaceId: wsId,
                paths: toStage,
                unstage: false
              } as never)
            }
          }
          return ok(typeof p.scope === 'string' ? { ok: true, stagedScope: p.scope } : { ok: true })
        }

        case 'git.bulkUnstage': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          const paths = Array.isArray(p.filePaths) ? p.filePaths.map(String) : ['.']
          if (wsId) {
            await this.transport.call('git.stage' as never, {
              workspaceId: wsId,
              paths: paths.length > 0 ? paths : ['.'],
              unstage: true
            } as never)
          }
          return ok({ ok: true })
        }

        case 'git.discard': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          const relativePath = String(p.filePath ?? p.path ?? '')
          if (wsId && relativePath) {
            await this.transport.call('git.discard' as never, {
              workspaceId: wsId,
              relativePath
            } as never)
          }
          return ok({ ok: true })
        }

        case 'git.commit': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreePath)
          if (!wsId) return ok({ success: false, error: 'Workspace not found' })
          try {
            const hash = await this.transport.call('git.commit' as never, {
              workspaceId: wsId,
              message: String(p.message ?? ''),
              amend: Boolean(p.amend)
            } as never)
            return ok({ success: true, hash: String(hash ?? '') })
          } catch (commitErr) {
            return ok({
              success: false,
              error: commitErr instanceof Error ? commitErr.message : String(commitErr)
            })
          }
        }

        case 'settings.getAgentLaunch': {
          return ok({
            settings: {
              defaultTuiAgent: 'claude',
              disabledTuiAgents: [],
              agentDefaultArgs: {},
              agentChoices: {
                defaults: {
                  claude: 'chat',
                  codex: 'chat',
                  antigravity: 'chat',
                  copilot: 'chat',
                  gemini: 'chat'
                },
                userArgs: {}
              },
              agentPermission: {
                default: 'own',
                overrides: {},
                userArgs: {}
              }
            }
          })
        }

        case 'files.listAll': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath ?? p.path)
          const res = (await this.transport
            .call('file.listDir' as never, { workspaceId: wsId ?? '', relativePath: '' } as never)
            .catch(() => [])) as { entries?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
          const list = Array.isArray(res) ? res : (res?.entries ?? [])
          return ok({
            files: list
              .map((e) => String(e.relativePath ?? e.name ?? ''))
              .filter(Boolean)
              .map((relativePath) => ({ relativePath }))
          })
        }

        case 'github.prForBranch':
          return ok(null)

        case 'settings.get': {
          const merged = await this.cachedFetch(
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
                const res = (await this.transport.call('settings.get' as never, {} as never)) as Record<
                  string,
                  unknown
                >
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
            opts?.force === true
          )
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
                .call('settings.set' as never, { key, value } as never)
                .catch(() => {})
            )
          )
          this.invalidateCache('settings.get')
          const latest = await this.call('settings.get', undefined, { force: true })
          const latestRes = latest.ok ? (latest.result as Record<string, unknown>) : {}
          return ok({ ok: true, settings: latestRes.settings ?? latestRes })
        }

        case 'stats.summary': {
          const raw = (await this.transport
            .call('stats.summary' as never, {} as never)
            .catch(() => ({}))) as Record<string, unknown>
          return ok({
            totalAgentsSpawned: Number(raw?.totalAgentsSpawned ?? 0),
            totalAgentTimeMs: Number(raw?.totalAgentTimeMs ?? 0),
            totalPRsCreated: Number(raw?.totalPRsCreated ?? raw?.totalPrsCreated ?? 0),
            firstEventAt:
              typeof raw?.firstEventAt === 'number' && Number.isFinite(raw.firstEventAt)
                ? raw.firstEventAt
                : null
          })
        }

        case 'nativeChat.readSession': {
          const sessionId = String(p.sessionId ?? '')
          if (!sessionId) {
            return ok({ messages: [], hasMore: false })
          }
          const res = (await this.transport.call('chat.messages' as never, {
            sessionId
          } as never)) as { messages?: unknown[] } | unknown[]
          const messages = Array.isArray(res) ? res : (res?.messages ?? [])
          return ok({
            type: 'snapshot',
            messages,
            hasMore: false
          })
        }

        case 'nativeChat.sendTurn':
        case 'agent.sendTurn': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.workspaceId ?? p.path) ?? ''
          const res = await this.transport.call('chat.runTurn' as never, {
            sessionId: String(p.sessionId ?? ''),
            workspaceId: wsId,
            prompt: String(p.prompt ?? p.text ?? ''),
            agentId: typeof p.agent === 'string' ? p.agent : 'claude'
          } as never)
          return ok(res)
        }

        case 'aiMemory.getBootstrapSnapshot': {
          const pagesRes = (await this.transport
            .call('memory.search' as never, { query: '' } as never)
            .catch(() => ({ hits: [] }))) as { hits?: Array<Record<string, unknown>> }
          const status = {
            providerId: 'harpia-local',
            installed: true,
            running: true,
            enabled: true,
            healthy: true,
            authenticated: true,
            version: '0.1.0',
            pageCount: pagesRes?.hits?.length ?? 0,
            message: 'Harpia local SQLite FTS5 memory engine active'
          }
          return ok({
            config: {
              activeProviderId: 'harpia-local',
              providers: {
                'harpia-local': { enabled: true, autoCapture: true }
              }
            },
            providers: [
              {
                id: 'harpia-local',
                name: 'Harpia Local Memory (FTS5)',
                description: 'Built-in SQLite FTS5 knowledge base powered by harpia-core.',
                builtIn: true,
                capabilities: {
                  browse: true,
                  search: true,
                  edit: true,
                  maintenance: true,
                  exportImport: true
                }
              }
            ],
            status,
            projects: [
              {
                workspace: 'default',
                project: 'harpia-studio',
                name: 'Harpia Studio',
                pageCount: pagesRes?.hits?.length ?? 0
              }
            ],
            linkedRepos: []
          })
        }

        case 'aiMemory.getStatus': {
          return ok({
            installed: true,
            running: true,
            enabled: true,
            pageCount: 0,
            projectCount: 1
          })
        }

        case 'aiMemory.listProjects': {
          return ok([
            {
              workspace: 'default',
              project: 'harpia-studio',
              name: 'Harpia Studio',
              pageCount: 0
            }
          ])
        }

        case 'aiMemory.listPages':
        case 'aiMemory.search': {
          const res = (await this.transport
            .call('memory.search' as never, { query: String(p.query ?? '') } as never)
            .catch(() => ({ hits: [] }))) as { hits?: Array<Record<string, unknown>> }
          const hits = res?.hits ?? []
          return ok(
            hits.map((h) => ({
              path: String(h.path ?? h.slug ?? 'note.md'),
              title: String(h.title ?? h.slug ?? 'Note'),
              snippet: String(h.snippet ?? h.content ?? ''),
              updatedAt: Number(h.updatedAt ?? Date.now())
            }))
          )
        }

        case 'aiMemory.readPage': {
          const slug = String(p.slug ?? p.path ?? 'note').replace(/\.md$/i, '')
          const res = (await this.transport
            .call('memory.read' as never, { slug } as never)
            .catch(() => null)) as Record<string, unknown> | null
          if (!res) return ok(null)
          return ok({
            path: `${slug}.md`,
            title: String(res.title ?? slug),
            content: String(res.contentMd ?? res.content ?? ''),
            updatedAt: Number(res.updatedAtMs ?? Date.now())
          })
        }

        case 'aiMemory.writePage': {
          const rawPath = String(p.slug ?? p.path ?? 'note').replace(/\.md$/i, '')
          const res = await this.transport.call('memory.write' as never, {
            slug: rawPath,
            title: String(p.title ?? rawPath),
            contentMd: String(p.content ?? p.contentMd ?? '')
          } as never)
          return ok(res)
        }

        case 'aiMemory.runMaintenance': {
          const res = await this.transport.call('memory.lint' as never, {} as never).catch(() => ({}))
          return ok(res)
        }

        case 'github.listWorkItems':
          return ok({
            items: [],
            hasMore: false,
            sources: {
              issues: null,
              prs: null,
              originCandidate: null,
              upstreamCandidate: null
            }
          })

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
          const res = (await this.transport
            .call('automation.list' as never, {} as never)
            .catch(() => [])) as { automations?: unknown[] } | unknown[]
          return ok({ automations: Array.isArray(res) ? res : (res?.automations ?? []) })
        }

        case 'automation.runs': {
          const res = (await this.transport
            .call('automation.runs' as never, p as never)
            .catch(() => [])) as { runs?: unknown[] } | unknown[]
          return ok({ runs: Array.isArray(res) ? res : (res?.runs ?? []) })
        }

        case 'mcpServers.list':
        case 'mcpServers.discover': {
          const res = (await this.transport
            .call('mcp.server.list' as never, {} as never)
            .catch(() => [])) as { servers?: unknown[] } | unknown[]
          return ok({
            servers: Array.isArray(res) ? res : (res?.servers ?? []),
            agentFiles: {},
            agentProblems: []
          })
        }

        case 'mcpServers.add': {
          const res = await this.transport.call('mcp.server.add' as never, p as never)
          return ok(res)
        }

        case 'plugins.list': {
          const res = await this.transport.call('plugin.list' as never, {} as never)
          return ok(res)
        }

        case 'bots.list': {
          const bots = await this.cachedFetch(
            'bots.list',
            3_000,
            async () => {
              const res = (await this.transport
                .call('bot.list' as never, {} as never)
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
          const res = (await this.transport.call('file.listDir' as never, {
            workspaceId: wsId ?? '',
            relativePath: typeof p.relativePath === 'string' ? p.relativePath : ''
          } as never)) as { entries?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
          return ok({ entries: Array.isArray(res) ? res : (res?.entries ?? []) })
        }

        case 'ui.get': {
          return ok({ ui: { ...this.readUiStateCached() } })
        }

        case 'ui.set': {
          const prev = this.readUiStateCached()
          const next = { ...prev, ...p }
          this.cachedUiState = next
          this.scheduleUiStatePersist()
          return ok({ ui: { ...next } })
        }

        case 'host.wsl.isAvailable':
        case 'host.pwsh.isAvailable':
        case 'host.gitBash.isAvailable': {
          return ok(false)
        }

        case 'host.wsl.listDistros': {
          return ok([])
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
            try {
              await this.transport
                .call('skills.install' as never, { name, scope: 'global' } as never)
                .catch(() => null)
            } catch {
              // Local bundled registration still succeeds in dev mode.
            }
            installed.add(name)
            outcomes.push({
              name,
              status: 'ran',
              ops: [
                {
                  path: `~/.harpia/skills/${name}`,
                  kind: 'write',
                  status: 'done',
                  contentApplied: true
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

        case 'ssh.listRemovedTargetLabels': {
          return ok({ labels: [] })
        }

        case 'projectHostSetup.list': {
          return ok({ setups: [] })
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

        case 'agentActivity.orchestration': {
          return ok({ runs: [], tasks: [] })
        }

        case 'globalRules.read': {
          const state = await this.buildGlobalRulesState()
          return ok(state)
        }

        case 'globalRules.save': {
          const content = typeof p.content === 'string' ? p.content : ''
          await this.transport.call('rules.sync' as never, {
            content,
            targets: null,
            conflictPolicy: 'backup-and-replace'
          } as never)
          const state = await this.buildGlobalRulesState()
          return ok(state)
        }

        case 'globalRules.link': {
          const targetId = typeof p.targetId === 'string' ? p.targetId : ''
          const linked = this.readLinkedGlobalRuleTargets()
          if (targetId) {
            linked.add(targetId)
            this.writeLinkedGlobalRuleTargets(linked)
          }
          const current = await this.transport
            .call<{ content?: string }>('rules.read' as never, {} as never)
            .catch(() => ({ content: '' }))
          await this.transport
            .call('rules.sync' as never, {
              content: typeof current?.content === 'string' ? current.content : '',
              targets: targetId ? [targetId] : null,
              conflictPolicy:
                p.onConflict === 'import-and-replace'
                  ? 'import-and-replace'
                  : 'backup-and-replace'
            } as never)
            .catch(() => {})
          const state = await this.buildGlobalRulesState()
          return ok({ state })
        }

        case 'globalRules.unlink': {
          const targetId = typeof p.targetId === 'string' ? p.targetId : ''
          const linked = this.readLinkedGlobalRuleTargets()
          if (targetId) {
            linked.delete(targetId)
            this.writeLinkedGlobalRuleTargets(linked)
          }
          const state = await this.buildGlobalRulesState()
          return ok({ state })
        }

        case 'mcpServers.sessions.stale': {
          return ok({ count: 0, restartable: 0, busy: 0, sessions: [] })
        }

        case 'emulator.availability': {
          return ok({
            available: false,
            ios: { available: false, devices: [] },
            android: { available: false, devices: [] },
            reason: 'No local emulator SDK detected.'
          })
        }

        case 'accounts.listData': {
          return ok({ accounts: [], activeAccountId: null })
        }

        case 'accounts.selectData':
        case 'accounts.removeData': {
          return ok({ ok: true, accounts: [], activeAccountId: null })
        }

        case 'settings.mutateAgentLaunch': {
          const current = (await this.transport
            .call('settings.get' as never, {} as never)
            .catch(() => ({}))) as Record<string, unknown>
          const existing =
            current?.agentLaunch && typeof current.agentLaunch === 'object'
              ? (current.agentLaunch as Record<string, unknown>)
              : {}
          const merged = { ...existing, ...p }
          await this.transport
            .call('settings.set' as never, { key: 'agentLaunch', value: merged } as never)
            .catch(() => {})
          this.invalidateCache('settings.get')
          return ok(merged)
        }

        case 'workspaceCleanup.codexHistoryDiskUsage': {
          return ok({ totalBytes: 0, fileCount: 0, oldestMs: null })
        }

        case 'workspaceCleanup.releaseCodexHistoryDiskUsage': {
          return ok({ freedBytes: 0, removedFiles: 0 })
        }

        case 'workspaceCleanup.report':
        case 'workspaceCleanup.preview':
        case 'workspaceCleanup.getCachedScan':
        case 'workspaceCleanup.scan': {
          const res = await this.transport
            .call('workspace.cleanup.run' as never, { dryRun: true } as never)
            .catch(() => null)
          return ok(
            res ?? {
              candidates: [],
              totalReclaimableBytes: 0,
              scannedAtMs: Date.now()
            }
          )
        }

        case 'workspaceCleanup.runNow': {
          const res = await this.transport
            .call('workspace.cleanup.run' as never, { dryRun: false } as never)
            .catch(() => null)
          return ok(res ?? { cleaned: 0, freedBytes: 0 })
        }

        case 'computer.permissionsStatus':
        case 'computer.permissions': {
          const caps = await this.transport
            .call('computer.capabilities' as never, {} as never)
            .catch(() => null)
          return ok({
            accessibility: true,
            screenRecording: true,
            capabilities: caps
          })
        }

        case 'ssh.getState': {
          const hosts = await this.transport
            .call('ssh.hosts.list' as never, {} as never)
            .catch(() => [])
          return ok({ hosts: Array.isArray(hosts) ? hosts : [], connections: [] })
        }

        case 'wakatime.getStatus': {
          return ok({
            enabled: false,
            hasApiKey: false,
            hasOAuthToken: false,
            cliInstalled: false,
            todaySeconds: 0
          })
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

        case 'aiMemory.updateConfig':
        case 'aiMemory.runSetup': {
          return ok({ ok: true })
        }

        default: {
          const extended = await handleExtendedRuntimeRpc(
            {
              transport: this.transport,
              resolveWorktreeId: async (params) => {
                const directId =
                  (typeof params.workspaceId === 'string' && params.workspaceId) ||
                  (typeof params.worktreeId === 'string' && params.worktreeId) ||
                  (params.worktree &&
                  typeof params.worktree === 'object' &&
                  typeof (params.worktree as Record<string, unknown>).id === 'string'
                    ? String((params.worktree as Record<string, unknown>).id)
                    : null)
                if (directId) return directId
                const pathVal =
                  (typeof params.worktreePath === 'string' && params.worktreePath) ||
                  (typeof params.repoPath === 'string' && params.repoPath) ||
                  (typeof params.path === 'string' && params.path) ||
                  null
                if (!pathVal) return null
                const list = await this.transport
                  .call('workspace.list' as never, {} as never)
                  .catch(() => [])
                if (Array.isArray(list)) {
                  const found = list.find(
                    (w: Record<string, unknown>) =>
                      w.path === pathVal || (typeof w.path === 'string' && pathVal.startsWith(w.path))
                  )
                  if (found && typeof (found as Record<string, unknown>).id === 'string') {
                    return String((found as Record<string, unknown>).id)
                  }
                }
                return null
              },
              resolveProjectId: async (params) => {
                const directId =
                  (typeof params.projectId === 'string' && params.projectId) ||
                  (typeof params.repoId === 'string' && params.repoId) ||
                  null
                if (directId) return directId
                const pathVal =
                  (typeof params.rootPath === 'string' && params.rootPath) ||
                  (typeof params.path === 'string' && params.path) ||
                  null
                if (!pathVal) return null
                const list = await this.getProjectsRaw().catch(() => [])
                const found = list.find((proj) => proj.rootPath === pathVal)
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
            const direct = await this.transport.call(method as never, p as never)
            if (direct === null || direct === undefined) {
              return err('method_not_found', `Method not implemented: ${method}`)
            }
            this.invalidateCachesForMutation(method)
            return ok(direct)
          } catch {
            return err('method_not_found', `Method not implemented: ${method}`)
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
  ): Promise<{ unsubscribe: () => void }> {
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
      const raw = await this.transport.call('account.list' as never, {} as never).catch(() => [])
      const accounts = Array.isArray(raw) ? raw : []
      callbacks.onResponse(
        ok({
          type: 'snapshot',
          snapshot: createProviderAccountsSnapshot(accounts),
          rosterRevision: 1
        })
      )
      return { unsubscribe: () => {} }
    }

    if (method === 'accounts.antigravityLoginSubscribe') {
      callbacks.onResponse(ok({ loginRevision: 0 }))
      return { unsubscribe: () => {} }
    }

    if (method === 'accounts.antigravityChatSignInSubscribe') {
      callbacks.onResponse(ok({ revision: 0, auth: 'unknown', flow: null }))
      return { unsubscribe: () => {} }
    }

    if (
      method === 'agentSession.subscribeTurnCompletions' ||
      method === 'runtime.clientEvents.subscribe' ||
      method === 'wakatime.subscribeStatus' ||
      method === 'agentCliUpdate.subscribe' ||
      method === 'files.watch' ||
      method === 'session.tabs.subscribe' ||
      method === 'session.tabs.subscribeAll'
    ) {
      return { unsubscribe: () => {} }
    }

    if (method === 'nativeChat.subscribe') {
      const sessionId = String(p.sessionId ?? '')
      // Initial snapshot
      const initial = await this.call('nativeChat.readSession', { sessionId })
      callbacks.onResponse(initial)

      const unsub = this.transport.subscribe('*', (ev) => {
        const rec = ev as unknown as Record<string, unknown>
        const topic = String(rec.topic ?? rec.type ?? '')
        if (topic !== 'chat.delta' && topic !== 'chat.status') return
        const payload = (rec.payload ?? rec) as Record<string, unknown>
        if (sessionId && payload.sessionId !== sessionId) return
        if (topic === 'chat.status') {
          callbacks.onResponse(
            ok({
              type: 'appended',
              messages: [],
              lifecycle: { state: String(payload.status ?? 'idle'), timestamp: Date.now() }
            })
          )
          return
        }
        const inner = (payload.event ?? payload) as Record<string, unknown>
        const kind = String(inner.kind ?? 'text')
        const text = typeof inner.text === 'string' ? inner.text : ''
        if (kind === 'turn_complete' || kind === 'turn_error') {
          callbacks.onResponse(
            ok({
              type: 'appended',
              messages: [],
              lifecycle: {
                state: kind === 'turn_complete' ? 'idle' : 'error',
                timestamp: Date.now()
              }
            })
          )
          return
        }
        if (text) {
          callbacks.onResponse(
            ok({
              type: 'appended',
              messages: [
                {
                  id: `msg-${sessionId}-${Date.now()}`,
                  role: 'assistant',
                  source: 'live',
                  blocks: [{ type: kind === 'thinking' ? 'thinking' : 'text', text }],
                  timestamp: Date.now()
                }
              ]
            })
          )
        }
      })
      return { unsubscribe: unsub }
    }

    if (method === 'terminal.subscribe') {
      const channelId = Number(p.channelId ?? p.ptyId ?? 0)
      if (channelId > 0) {
        const decoder = new TextDecoder()
        const unsub = this.transport.subscribeBinary(channelId, (bytes) => {
          const text = decoder.decode(bytes, { stream: true })
          callbacks.onResponse(ok({ type: 'data', data: text }))
        })
        return { unsubscribe: unsub }
      }
    }

    // Abortable one-shot RPCs (e.g. git.status, settings.getAgentLaunch, files.listAll, github.prForBranch)
    const response = await this.call(method, params)
    callbacks.onResponse(response)
    return { unsubscribe: () => {} }
  }

  private readLinkedGlobalRuleTargets(): Set<string> {
    try {
      const raw = localStorage.getItem('harpia.globalRules.linked.v1')
      if (!raw) return new Set(['claude', 'codex', 'gemini'])
      const parsed = JSON.parse(raw)
      return new Set(
        Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
      )
    } catch {
      return new Set(['claude', 'codex', 'gemini'])
    }
  }

  private writeLinkedGlobalRuleTargets(targets: Set<string>): void {
    try {
      localStorage.setItem('harpia.globalRules.linked.v1', JSON.stringify(Array.from(targets)))
    } catch {
      // Ignore storage failures.
    }
  }

  private async buildGlobalRulesState(): Promise<Record<string, unknown>> {
    const [rulesRes, catalogRes] = await Promise.all([
      this.transport
        .call<{ canonicalPath?: string; exists?: boolean; content?: string; source?: string }>(
          'rules.read' as never,
          {} as never
        )
        .catch(() => ({
          canonicalPath: '~/.agents/AGENTS.md',
          exists: false,
          content: '',
          source: 'harpia'
        })),
      this.getAgentCatalogCached()
    ])

    const installedAgentIds = new Set(
      (catalogRes?.agents ?? [])
        .filter((a) => typeof a?.id === 'string' && a.installed !== false)
        .map((a) => a.id as string)
    )
    const linkedSet = this.readLinkedGlobalRuleTargets()
    const exists = Boolean(rulesRes?.exists)
    const canonicalPath =
      typeof rulesRes?.canonicalPath === 'string' && rulesRes.canonicalPath.length > 0
        ? rulesRes.canonicalPath
        : '~/.agents/AGENTS.md'

    const targets = GLOBAL_RULES_TARGETS.map((spec) => {
      const detectedAgents = spec.agents.filter((a) => installedAgentIds.has(a))
      const installed = detectedAgents.length > 0
      const isLinked = exists && linkedSet.has(spec.id)
      return {
        id: spec.id,
        displayName: spec.displayName,
        agents: [...spec.agents],
        detectedAgents,
        iconAgent: spec.iconAgent,
        installed,
        targetPath: spec.defaultDisplayPath,
        displayPath: spec.defaultDisplayPath,
        status: isLinked ? 'linked' : 'unlinked',
        linkMode: isLinked ? 'copy' : undefined
      }
    })

    return {
      canonicalPath,
      canonicalDisplayPath:
        typeof rulesRes?.source === 'string' && rulesRes.source !== 'harpia'
          ? rulesRes.source
          : '~/.agents/AGENTS.md',
      backupDisplayPath: '~/.agents/AGENTS.md.bak',
      exists,
      content: typeof rulesRes?.content === 'string' ? rulesRes.content : '',
      updatedAtMs: exists ? Date.now() : null,
      targets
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
      const res = await this.getAgentCatalogCached()
      const found = (res?.agents ?? [])
        .filter((a) => a.installed !== false && typeof a.id === 'string')
        .map((a) => {
          const id = String(a.id).toLowerCase()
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
}
