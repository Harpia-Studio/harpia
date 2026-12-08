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

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: `harpia-err-${Date.now()}`,
    ok: false,
    error: { code, message }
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
    isMainWorktree: false,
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

  private async refreshWorkspaceIndex(): Promise<{ projects: RawProject[]; workspaces: RawWorkspace[] }> {
    const projectsRes = (await this.transport.call('project.list' as never, {} as never)) as
      | { projects?: RawProject[] }
      | RawProject[]
    const projects = Array.isArray(projectsRes) ? projectsRes : (projectsRes?.projects ?? [])
    const workspacesRes = (await this.transport.call('workspace.list' as never, {} as never)) as
      | { workspaces?: RawWorkspace[] }
      | RawWorkspace[]
    const workspaces = Array.isArray(workspacesRes)
      ? workspacesRes
      : (workspacesRes?.workspaces ?? [])
    this.workspaceByPath.clear()
    this.workspaceById.clear()
    for (const ws of workspaces) {
      this.workspaceByPath.set(ws.path, ws)
      this.workspaceById.set(ws.id, ws)
      this.workspaceById.set(`${ws.projectId}::${ws.path}`, ws)
    }
    return { projects, workspaces }
  }

  private resolveWorkspaceId(selector: unknown): string | undefined {
    if (!selector) return undefined
    if (typeof selector === 'string') {
      const hit = this.workspaceById.get(selector) ?? this.workspaceByPath.get(selector)
      if (hit) return hit.id
      if (selector.includes('::')) {
        const pathPart = selector.split('::').slice(1).join('::')
        return this.workspaceByPath.get(pathPart)?.id
      }
      return selector
    }
    if (typeof selector === 'object' && selector !== null) {
      const rec = selector as Record<string, unknown>
      if (typeof rec.worktreeId === 'string') return this.resolveWorkspaceId(rec.worktreeId)
      if (typeof rec.worktreePath === 'string') return this.resolveWorkspaceId(rec.worktreePath)
      if (typeof rec.path === 'string') return this.resolveWorkspaceId(rec.path)
      if (typeof rec.workspaceId === 'string') return rec.workspaceId
      if (typeof rec.id === 'string') return this.resolveWorkspaceId(rec.id)
    }
    return undefined
  }

  async call(
    method: string,
    params?: unknown,
    _opts?: { timeoutMs?: number; force?: boolean; expectedConnectionEpoch?: number }
  ): Promise<RuntimeRpcResponse<unknown>> {
    const p = (params ?? {}) as Record<string, unknown>
    try {
      switch (method) {
        case 'status.get': {
          const info = (await this.transport.call('system.info' as never, {} as never)) as Record<
            string,
            unknown
          >
          const rawOs = String(info?.os ?? 'linux').toLowerCase()
          const hostPlatform =
            rawOs === 'macos' || rawOs === 'darwin'
              ? 'darwin'
              : rawOs === 'windows' || rawOs === 'win32'
                ? 'win32'
                : 'linux'
          const status = {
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
            status: status as unknown as RuntimeHostStatusSnapshot['status'],
            verification: 'verified',
            transport: 'ready'
          }
          this.cachedStatus = snapshot
          this.publishStatus?.(snapshot)
          return ok(status)
        }

        case 'repo.list': {
          const { projects } = await this.refreshWorkspaceIndex()
          return ok({ repos: projects.map(mapProjectToRepo) })
        }

        case 'repo.add': {
          const added = (await this.transport.call('project.add' as never, {
            path: String(p.path ?? ''),
            name: typeof p.displayName === 'string' && p.displayName.trim() ? p.displayName.trim() : undefined
          } as never)) as { project?: RawProject } & RawProject
          const project = added.project ?? added
          await this.refreshWorkspaceIndex()
          return ok({ repo: mapProjectToRepo(project) })
        }

        case 'repo.remove': {
          const id = String(p.repo ?? p.repoId ?? p.id ?? '')
          await this.transport.call('project.remove' as never, { projectId: id } as never)
          await this.refreshWorkspaceIndex()
          return ok({ removed: true })
        }

        case 'repo.gitAvailable':
          return ok({ available: true })

        case 'repo.hooksCheck':
          return ok({ hasSetupScript: false, hasArchiveScript: false, trusted: true })

        case 'projectGroup.list':
          return ok({ groups: [] })

        case 'folderWorkspace.list':
          return ok({ workspaces: [] })

        case 'session.tabs.list':
          return ok({ tabs: [] })

        case 'workspacePorts.scan': {
          const ports = await this.transport
            .call('terminal.ports' as never, {} as never)
            .catch(() => [])
          return ok({ ports: Array.isArray(ports) ? ports : [] })
        }

        case 'accounts.list': {
          const accounts = await this.transport
            .call('account.list' as never, {} as never)
            .catch(() => [])
          return ok({ accounts: Array.isArray(accounts) ? accounts : [] })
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

        case 'git.checkIgnored':
          return ok([])

        case 'git.upstreamStatus':
          return ok({ upstream: 'origin/main', ahead: 0, behind: 0 })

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
          const created = (await this.transport.call('workspace.create' as never, {
            projectId: String(p.repo ?? p.repoId ?? ''),
            name: String(p.name ?? 'workspace'),
            baseBranch: typeof p.baseBranch === 'string' ? p.baseBranch : undefined
          } as never)) as { workspace?: RawWorkspace } & RawWorkspace
          const ws = created.workspace ?? created
          await this.refreshWorkspaceIndex()
          return ok({ worktree: mapWorkspaceToWorktree(ws) })
        }

        case 'worktree.remove': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.id)
          if (wsId) {
            await this.transport.call('workspace.delete' as never, { workspaceId: wsId } as never)
            await this.refreshWorkspaceIndex()
          }
          return ok({ removed: true })
        }

        case 'worktree.sleep': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (wsId) {
            await this.transport.call('workspace.sleep' as never, { workspaceId: wsId } as never)
          }
          return ok({ outcome: 'slept' })
        }

        case 'worktree.wake': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          if (wsId) {
            await this.transport.call('workspace.wake' as never, { workspaceId: wsId } as never)
          }
          return ok({ outcome: 'awake' })
        }

        case 'terminal.list': {
          const res = (await this.transport.call('terminal.list' as never, {} as never)) as {
            sessions?: Array<Record<string, unknown>>
            terminals?: Array<Record<string, unknown>>
          }
          return ok({ terminals: res?.terminals ?? res?.sessions ?? [] })
        }

        case 'terminal.create': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId ?? p.cwd)
          const res = (await this.transport.call('terminal.create' as never, {
            workspaceId: wsId,
            cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
            cols: typeof p.cols === 'number' ? p.cols : 120,
            rows: typeof p.rows === 'number' ? p.rows : 32
          } as never)) as Record<string, unknown>
          return ok({ terminal: res, ptyId: res.ptyId ?? res.id })
        }

        case 'terminal.send':
        case 'terminal.write': {
          await this.transport.call('terminal.write' as never, {
            ptyId: String(p.terminal ?? p.ptyId ?? p.id ?? ''),
            data: String(p.text ?? p.data ?? '')
          } as never)
          return ok({ ok: true })
        }

        case 'terminal.resize': {
          await this.transport.call('terminal.resize' as never, {
            ptyId: String(p.terminal ?? p.ptyId ?? p.id ?? ''),
            cols: Number(p.cols ?? 120),
            rows: Number(p.rows ?? 32)
          } as never)
          return ok({ ok: true })
        }

        case 'terminal.close':
        case 'terminal.kill': {
          await this.transport.call('terminal.kill' as never, {
            ptyId: String(p.terminal ?? p.ptyId ?? p.id ?? '')
          } as never)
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
        case 'fs.readFile': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          const res = (await this.transport.call('file.read' as never, {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? '')
          } as never)) as Record<string, unknown>
          return ok({
            content: String(res?.content ?? ''),
            isBinary: Boolean(res?.isBinary),
            size: Number(res?.size ?? String(res?.content ?? '').length)
          })
        }

        case 'files.writeFile':
        case 'files.write':
        case 'fs.writeFile': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath)
          await this.transport.call('file.write' as never, {
            workspaceId: wsId ?? '',
            relativePath: String(p.relativePath ?? p.path ?? ''),
            content: String(p.content ?? '')
          } as never)
          return ok({ ok: true })
        }

        case 'hostedReview.forBranch':
          return ok({ review: null })

        case 'session.tabs.createTerminal': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.worktreeId)
          const wsObj = wsId ? this.workspaceById.get(wsId) : undefined
          const spawned = (await this.transport.call('terminal.create' as never, {
            workspaceId: wsId,
            cwd: wsObj?.path,
            cols: 120,
            rows: 32
          } as never)) as Record<string, unknown>
          const ptyId = String(spawned.ptyId ?? spawned.id ?? `pty-${Date.now()}`)
          const tabId = `tab-${ptyId}`
          return ok({
            tab: {
              id: tabId,
              ptyId,
              worktreeId: wsObj ? `${wsObj.projectId}::${wsObj.path}` : String(p.worktreeId ?? ''),
              title: typeof p.title === 'string' ? p.title : 'Terminal',
              customTitle: null,
              color: null,
              sortOrder: 0,
              createdAt: Date.now()
            },
            ptyId,
            terminal: spawned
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
          const agents = await this.agentSessions.getInstalledAgentIds()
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

        case 'agentSession.stop': {
          const res = await this.agentSessions.stopTurn(String(p.sessionId ?? ''))
          return ok(res)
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
          if (!wsId) return ok({ files: [], entries: [], branch: 'main', ahead: 0, behind: 0, isClean: true })
          const raw = (await this.transport
            .call('git.changedFiles' as never, { id: wsId } as never)
            .catch(() => [])) as
            | { files?: Array<Record<string, unknown>> }
            | Array<Record<string, unknown>>
          const list = Array.isArray(raw) ? raw : (raw?.files ?? [])
          const entries: Array<Record<string, unknown>> = []
          for (const f of list) {
            const path = String(f.relativePath ?? f.path ?? '')
            if (!path) continue
            const rawStatus = String(f.status ?? 'modified').toLowerCase()
            const status =
              f.untracked === true || rawStatus === 'untracked' || rawStatus === '?'
                ? 'untracked'
                : rawStatus === 'added' || rawStatus === 'a'
                  ? 'added'
                  : rawStatus === 'deleted' || rawStatus === 'd'
                    ? 'deleted'
                    : rawStatus === 'renamed' || rawStatus === 'r'
                      ? 'renamed'
                      : 'modified'
            if (f.staged === true) {
              entries.push({ path, area: 'staged', status })
            }
            if (f.untracked === true) {
              entries.push({ path, area: 'untracked', status: 'untracked' })
            } else if (f.unstaged === true || f.staged !== true) {
              entries.push({ path, area: 'unstaged', status })
            }
          }
          const wsObj = this.workspaceById.get(wsId)
          return ok({
            branch: wsObj?.branch ?? 'main',
            ahead: 0,
            behind: 0,
            files: entries,
            entries,
            isClean: entries.length === 0
          })
        }

        case 'git.diff': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.path)
          if (!wsId) return ok({ diff: '' })
          const res = await this.transport.call('git.diff' as never, {
            workspaceId: wsId,
            relativePath: typeof p.path === 'string' ? p.path : undefined,
            staged: Boolean(p.staged)
          } as never)
          return ok(res)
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
          return ok({ files: list.map((e) => String(e.name ?? '')).filter(Boolean) })
        }

        case 'github.prForBranch':
          return ok(null)

        case 'settings.get': {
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
              res && typeof res.settings === 'object' && res.settings !== null
                ? (res.settings as Record<string, unknown>)
                : {}
            const merged = { ...defaults, ...saved }
            return ok({ ...merged, settings: merged })
          } catch {
            return ok({ ...defaults, settings: defaults })
          }
        }

        case 'settings.set': {
          const res = await this.transport.call('settings.set' as never, p as never)
          return ok(res)
        }

        case 'stats.summary': {
          const res = await this.transport.call('stats.summary' as never, {} as never)
          return ok(res)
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
          const res = await this.transport.call('chat.runTurn' as never, {
            sessionId: String(p.sessionId ?? ''),
            prompt: String(p.prompt ?? p.text ?? ''),
            providerId: typeof p.agent === 'string' ? p.agent : undefined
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

        case 'aiMemory.writePage': {
          const res = await this.transport.call('memory.write' as never, {
            slug: String(p.slug ?? 'note'),
            title: String(p.title ?? 'Untitled'),
            content: String(p.content ?? '')
          } as never)
          return ok(res)
        }

        case 'github.listWorkItems':
          return ok({ items: [], hasMore: false })

        case 'skills.discover':
        case 'skills.list': {
          const res = (await this.transport
            .call('skills.list' as never, {} as never)
            .catch(() => [])) as { skills?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
          const rawSkills = Array.isArray(res) ? res : Array.isArray(res?.skills) ? res.skills : []
          const skills = rawSkills.map((s, idx) => ({
            id: String(s.id ?? s.name ?? `skill-${idx}`),
            name: String(s.name ?? `skill-${idx}`),
            description: typeof s.description === 'string' ? s.description : null,
            providers: ['claude', 'codex'],
            sourceKind: 'home',
            sourceLabel: 'Harpia Skills',
            rootPath: String(s.path ?? ''),
            directoryPath: String(s.path ?? ''),
            skillFilePath: String(s.path ?? ''),
            installed: true,
            updatedAt: null
          }))
          return ok({ skills, sources: [] })
        }

        case 'automations.list': {
          const res = await this.transport.call('automation.list' as never, {} as never)
          return ok(res)
        }

        case 'plugins.list': {
          const res = await this.transport.call('plugin.list' as never, {} as never)
          return ok(res)
        }

        case 'bots.list': {
          const res = (await this.transport
            .call('bot.list' as never, {} as never)
            .catch(() => ({ bots: [] }))) as { bots?: unknown[] } | unknown[]
          const bots = Array.isArray(res) ? res : (res?.bots ?? [])
          return ok(bots)
        }

        case 'fs.listDir':
        case 'fs.readdir': {
          const wsId = this.resolveWorkspaceId(p.worktree ?? p.rootPath ?? p.path)
          const res = (await this.transport.call('file.list' as never, {
            workspaceId: wsId ?? '',
            relativePath: typeof p.relativePath === 'string' ? p.relativePath : ''
          } as never)) as { entries?: Array<Record<string, unknown>> }
          return ok({ entries: res?.entries ?? [] })
        }

        default: {
          // Try direct passthrough to harpia-core for any matching method name.
          try {
            const direct = await this.transport.call(method as never, p as never)
            if (direct === null || direct === undefined) {
              return err('method_not_found', `Method not implemented: ${method}`)
            }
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

    if (
      method === 'agentSession.subscribeTurnCompletions' ||
      method === 'runtime.clientEvents.subscribe' ||
      method === 'accounts.subscribe' ||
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
        if (topic === 'chat.delta' || topic === 'chat.status' || topic === 'agent_turn_chunk') {
          const payload = (rec.payload ?? rec) as Record<string, unknown>
          if (!sessionId || payload.sessionId === sessionId) {
            callbacks.onResponse(
              ok({
                type: 'appended',
                messages: Array.isArray(payload.messages)
                  ? payload.messages
                  : [
                      {
                        id: String(payload.id ?? `msg-${Date.now()}`),
                        role: String(payload.role ?? 'assistant'),
                        content: String(payload.text ?? payload.delta ?? payload.content ?? ''),
                        timestamp: Date.now()
                      }
                    ]
              })
            )
          }
        }
      })
      return { unsubscribe: unsub }
    }

    if (method === 'terminal.subscribe') {
      const channelId = Number(p.channelId ?? p.ptyId ?? 0)
      if (channelId > 0) {
        const unsub = this.transport.subscribeBinary(channelId, (bytes) => {
          const text = new TextDecoder().decode(bytes)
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
}
