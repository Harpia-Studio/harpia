import { afterEach, describe, expect, it } from 'vitest'
import type { HarpiaTransport, ProjectRecord } from '@harpia/protocol'
import {
  HarpiaRuntimeClient,
  MULTI_REPO_CATALOG_SETTINGS_KEY
} from './harpia-runtime-client'
import { installHarpiaStudioApi } from './install-harpia-api'
import {
  getHiddenMultiRepoProjectMemberRepos,
  isMultiRepoProject
} from '../shared/project/multi-repo-project'
import { fetchProjectHostSetupCompatibility } from '../renderer/src/store/projects/project-host-routing'
import type { NestedRepoScanResult } from '../shared/project/groups/project-group-types'
import type { MultiRepoWorkspaceStatusSnapshot } from '../shared/project/source-control/multi-repo-source-control-types'
import type { Repo } from '../shared/repository/repo-types'

function createMultiRepoMockTransport(options?: {
  initialProjects?: ProjectRecord[]
  initialSettings?: Record<string, unknown>
  scanResponse?: NestedRepoScanResult
  probeResponse?: {
    path: string
    displayName: string
    kind: 'git' | 'folder'
    gitRemoteIdentity?: { canonicalKey: string; remoteName: string; remoteUrl: string }
  }
  multiRepoStatusResponse?: MultiRepoWorkspaceStatusSnapshot
}) {
  const calls: Array<{ method: string; params: unknown }> = []
  const projects: ProjectRecord[] = [...(options?.initialProjects ?? [])]
  const settings: Record<string, unknown> = { ...(options?.initialSettings ?? {}) }
  let seq = projects.length

  const transport: HarpiaTransport = {
    kind: 'websocket',
    endpointLabel: 'multi-repo-test',
    call: async <TResult,>(method: string, params?: unknown): Promise<TResult> => {
      calls.push({ method, params })
      const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>

      if (method === 'project.list') {
        return [...projects] as TResult
      }
      if (method === 'workspace.list') {
        return [] as TResult
      }
      if (method === 'project.add') {
        const rootPath = String(p.rootPath ?? '')
        const existing = projects.find((entry) => entry.rootPath === rootPath)
        if (existing) {
          return { ...existing } as TResult
        }
        seq += 1
        const name =
          typeof p.name === 'string' && p.name.trim()
            ? p.name.trim()
            : rootPath.split('/').filter(Boolean).at(-1) ?? `proj-${seq}`
        const isRootFolder = rootPath === '/repos/bidchex-repos'
        const now = 1_700_000_000_000 + seq * 1000
        const record: ProjectRecord = {
          id: `proj-${seq}`,
          name,
          rootPath,
          kind: isRootFolder ? 'folder' : 'git',
          hidden: false,
          icon: null,
          groupName: null,
          createdAtMs: now,
          updatedAtMs: now
        }
        projects.push(record)
        return { ...record } as TResult
      }
      if (method === 'project.update') {
        const id = String(p.id ?? '')
        const idx = projects.findIndex((entry) => entry.id === id)
        if (idx >= 0) {
          const updated: ProjectRecord = {
            ...projects[idx]!,
            ...(typeof p.name === 'string' ? { name: p.name } : {}),
            ...(typeof p.hidden === 'boolean' ? { hidden: p.hidden } : {}),
            updatedAtMs: Date.now()
          }
          projects[idx] = updated
          return { ...updated } as TResult
        }
        return { id, name: String(p.name ?? id) } as TResult
      }
      if (method === 'project.remove') {
        const id = String(p.id ?? '')
        const idx = projects.findIndex((entry) => entry.id === id)
        if (idx >= 0) projects.splice(idx, 1)
        return true as TResult
      }
      if (method === 'settings.get') {
        return { entries: { ...settings } } as TResult
      }
      if (method === 'settings.set') {
        const key = String(p.key ?? '')
        if (key) {
          settings[key] = structuredClone(p.value)
        }
        return { key, updatedAtMs: Date.now() } as TResult
      }
      if (method === 'git.scanNestedRepos') {
        return (
          options?.scanResponse ?? {
            selectedPath: String(p.path ?? '/repos/bidchex-repos'),
            selectedPathKind: 'non_git_folder',
            repos: [
              { path: '/repos/bidchex-repos/bidchex-backend', displayName: 'bidchex-backend', depth: 1 },
              { path: '/repos/bidchex-repos/bidchex-frontend', displayName: 'bidchex-frontend', depth: 1 }
            ],
            truncated: false,
            timedOut: false,
            stopped: false,
            durationMs: 12,
            maxDepth: typeof p.maxDepth === 'number' ? p.maxDepth : 3,
            maxRepos: typeof p.maxRepos === 'number' ? p.maxRepos : 100,
            timeoutMs: typeof p.timeoutMs === 'number' ? p.timeoutMs : null
          }
        ) as TResult
      }
      if (method === 'project.probeMemberPath') {
        return (
          options?.probeResponse ?? {
            path: String(p.path ?? ''),
            displayName: String(p.path ?? '').split('/').filter(Boolean).at(-1) ?? 'repo',
            kind: 'git',
            gitRemoteIdentity: {
              canonicalKey: 'github.com/bidchex/bidchex-backend',
              remoteName: 'origin',
              remoteUrl: 'https://github.com/bidchex/bidchex-backend.git'
            }
          }
        ) as TResult
      }
      if (method === 'project.getMultiRepoStatus') {
        return (
          options?.multiRepoStatusResponse ?? {
            workspaceRoot: String(p.workspaceRoot ?? ''),
            repositories: [
              {
                rootPath: '/repos/bidchex-repos/bidchex-backend',
                relativePath: 'bidchex-backend',
                displayName: 'bidchex-backend',
                branch: 'main',
                upstream: 'origin/main',
                ahead: 1,
                behind: 0,
                changes: [
                  {
                    path: 'src/app.ts',
                    indexStatus: ' ',
                    worktreeStatus: 'M',
                    staged: false,
                    unstaged: true,
                    untracked: false
                  }
                ]
              }
            ],
            totalChangedFiles: 1,
            scannedAt: Date.now()
          }
        ) as TResult
      }
      return { ok: true } as TResult
    },
    subscribe: () => () => {},
    sendBinary: async () => new Uint8Array(),
    dispose: () => {}
  }

  return { transport, calls, projects, settings }
}

function setupWindowShim(): void {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>
    localStorage?: Storage
  }
  if (!g.localStorage) {
    const store = new Map<string, string>()
    g.localStorage = {
      get length() {
        return store.size
      },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      removeItem: (k: string) => {
        store.delete(k)
      },
      setItem: (k: string, v: string) => {
        store.set(k, v)
      }
    }
  }
  if (!g.window) {
    g.window = {
      location: { origin: 'http://localhost:5173', protocol: 'http:', href: 'http://localhost:5173' },
      localStorage: g.localStorage
    }
  } else if (!g.window.location) {
    g.window.location = {
      origin: 'http://localhost:5173',
      protocol: 'http:',
      href: 'http://localhost:5173'
    }
  }
}

describe('Harpia multi-repo bridge wiring', () => {
  afterEach(() => {
    const g = globalThis as unknown as { window?: Record<string, unknown> }
    if (g.window) {
      delete g.window.api
    }
  })

  it('scans nested repos through Rust git.scanNestedRepos and emits progress listeners', async () => {
    setupWindowShim()
    const mock = createMultiRepoMockTransport()
    installHarpiaStudioApi(mock.transport)

    const progressEvents: Array<{ scanId: string; scan: NestedRepoScanResult }> = []
    const unsub = window.api.projectGroups.onNestedScanProgress((ev) => {
      progressEvents.push(ev)
    })

    const scan = await window.api.projectGroups.scanNested({
      path: '/repos/bidchex-repos',
      scanId: 'scan-42',
      options: { maxDepth: 2, maxRepos: 50 }
    })
    unsub()

    expect(scan.selectedPath).toBe('/repos/bidchex-repos')
    expect(scan.selectedPathKind).toBe('non_git_folder')
    expect(scan.repos).toHaveLength(2)
    expect(scan.repos[0]?.displayName).toBe('bidchex-backend')
    expect(progressEvents).toHaveLength(1)
    expect(progressEvents[0]?.scanId).toBe('scan-42')
    expect(mock.calls.some((c) => c.method === 'git.scanNestedRepos')).toBe(true)

    const cancelled = await window.api.projectGroups.cancelNestedScan({ scanId: 'scan-99' })
    expect(cancelled).toBe(true)
    const stoppedScan = await window.api.projectGroups.scanNested({
      path: '/repos/bidchex-repos',
      scanId: 'scan-99'
    })
    expect(stoppedScan.stopped).toBe(true)
  })

  it('imports a Multi-Repo Project (mode: project), hides auto-added members, preserves members via listHostSetups, and survives reload', async () => {
    setupWindowShim()
    const preExistingChild: ProjectRecord = {
      id: 'proj-existing-mobile',
      name: 'bidchex-mobile',
      rootPath: '/repos/bidchex-repos/bidchex-mobile',
      kind: 'git',
      hidden: false,
      icon: null,
      groupName: null,
      createdAtMs: 1_699_000_000_000,
      updatedAtMs: 1_699_000_000_000
    }
    const mock = createMultiRepoMockTransport({ initialProjects: [preExistingChild] })
    installHarpiaStudioApi(mock.transport)

    const importResult = await window.api.projectGroups.importNested({
      parentPath: '/repos/bidchex-repos',
      groupName: 'bidchex-repos',
      projectPaths: [
        '/repos/bidchex-repos/bidchex-backend',
        '/repos/bidchex-repos/bidchex-frontend',
        '/repos/bidchex-repos/bidchex-mobile'
      ],
      mode: 'project'
    })

    expect(importResult.importedCount).toBe(1)
    expect(importResult.alreadyKnownCount).toBe(0)
    expect(importResult.failedCount).toBe(0)
    expect(importResult.projects).toHaveLength(1)
    const anchorProjectId = importResult.projects[0]?.projectId
    expect(anchorProjectId).toBeTruthy()
    expect(importResult.projects[0]?.status).toBe('imported')

    // Persisted catalog in SQLite settings.set
    expect(
      mock.calls.some(
        (c) =>
          c.method === 'settings.set' &&
          (c.params as { key?: string })?.key === MULTI_REPO_CATALOG_SETTINGS_KEY
      )
    ).toBe(true)

    const [projects, setups, repos] = await Promise.all([
      window.api.projects.list(),
      window.api.projects.listHostSetups(),
      window.api.repos.list()
    ])

    const anchorRepo = repos.find((r) => r.id === anchorProjectId)
    const anchorProject = projects.find((p) => p.id === anchorProjectId)
    expect(anchorRepo).toBeDefined()
    expect(anchorRepo?.kind).toBe('folder')
    expect(anchorProject).toBeDefined()
    expect(isMultiRepoProject(anchorProject, anchorRepo)).toBe(true)
    expect(anchorProject?.members).toHaveLength(4)
    expect(anchorProject?.members?.[0]).toMatchObject({
      kind: 'folder',
      repoId: anchorProjectId,
      sourcePath: '/repos/bidchex-repos'
    })
    expect(anchorProject?.members?.slice(1).map((m) => m.displayName)).toEqual([
      'bidchex-backend',
      'bidchex-frontend',
      'bidchex-mobile'
    ])

    // Auto-registered children have hiddenAt; pre-existing top-level repo stays visible
    const backendRepo = repos.find((r) => r.path === '/repos/bidchex-repos/bidchex-backend')
    const frontendRepo = repos.find((r) => r.path === '/repos/bidchex-repos/bidchex-frontend')
    const mobileRepo = repos.find((r) => r.path === '/repos/bidchex-repos/bidchex-mobile')
    expect(typeof backendRepo?.hiddenAt).toBe('number')
    expect(typeof frontendRepo?.hiddenAt).toBe('number')
    expect(mobileRepo?.hiddenAt).toBeUndefined()

    const hiddenMembers = getHiddenMultiRepoProjectMemberRepos(repos, projects)
    expect(hiddenMembers.has(backendRepo!)).toBe(true)
    expect(hiddenMembers.has(frontendRepo!)).toBe(true)
    expect(hiddenMembers.has(mobileRepo!)).toBe(false)

    // listHostSetups + fetchProjectHostSetupCompatibility preserve Project.members
    expect(setups.length).toBe(repos.length)
    const compatibility = await fetchProjectHostSetupCompatibility({ kind: 'local' }, repos)
    const compatAnchor = compatibility.projects.find((p) => p.id === anchorProjectId)
    expect(compatAnchor?.members).toHaveLength(4)
    expect(isMultiRepoProject(compatAnchor, anchorRepo)).toBe(true)

    // Reloading a fresh HarpiaRuntimeClient against the same persisted SQLite settings restores everything
    const freshClient = new HarpiaRuntimeClient({
      transport: mock.transport,
      environmentId: 'harpia-local'
    })
    const reloadedProjects = await freshClient.listProjects()
    const reloadedReposRes = await freshClient.call<{ repos: Repo[] }>('repo.list')
    expect(reloadedReposRes.ok).toBe(true)
    const reloadedRepos = reloadedReposRes.ok ? reloadedReposRes.result.repos : []
    const reloadedAnchorProject = reloadedProjects.find((p) => p.id === anchorProjectId)
    const reloadedAnchorRepo = reloadedRepos.find((r) => r.id === anchorProjectId)
    const reloadedBackendRepo = reloadedRepos.find(
      (r) => r.path === '/repos/bidchex-repos/bidchex-backend'
    )

    expect(isMultiRepoProject(reloadedAnchorProject, reloadedAnchorRepo)).toBe(true)
    expect(reloadedAnchorProject?.members).toHaveLength(4)
    expect(typeof reloadedBackendRepo?.hiddenAt).toBe('number')
    freshClient.close()
  })

  it('imports nested repos in group mode and supports full projectGroups CRUD', async () => {
    setupWindowShim()
    const mock = createMultiRepoMockTransport()
    installHarpiaStudioApi(mock.transport)

    const result = await window.api.projectGroups.importNested({
      parentPath: '/repos/bidchex-repos',
      groupName: 'BidChex Group',
      projectPaths: [
        '/repos/bidchex-repos/bidchex-backend',
        '/repos/bidchex-repos/bidchex-frontend'
      ],
      mode: 'group'
    })

    expect(result.group).toBeDefined()
    expect(result.group?.name).toBe('BidChex Group')
    expect(result.importedCount).toBe(2)
    expect(result.failedCount).toBe(0)

    const groups = await window.api.projectGroups.list()
    expect(groups).toHaveLength(1)
    expect(groups[0]?.id).toBe(result.group?.id)

    const repos = await window.api.repos.list()
    expect(repos).toHaveLength(2)
    expect(repos.every((r) => r.projectGroupId === result.group?.id)).toBe(true)
    expect(repos.every((r) => r.hiddenAt === undefined)).toBe(true)

    // Update & updateMany
    const updated = await window.api.projectGroups.update({
      groupId: result.group!.id,
      updates: { name: 'BidChex Core', isCollapsed: true, rootProjectOrder: 5 }
    })
    expect(updated?.name).toBe('BidChex Core')
    expect(updated?.isCollapsed).toBe(true)
    expect(updated?.rootProjectOrder).toBe(5)

    const batch = await window.api.projectGroups.updateMany({
      mutations: [{ groupId: result.group!.id, updates: { tabOrder: 2000 } }]
    })
    expect(batch?.[0]?.tabOrder).toBe(2000)

    // checkHooks returns valid GroupHookCheckResult
    const hooks = await window.api.projectGroups.checkHooks({ groupId: result.group!.id })
    expect(hooks.status).toBe('ok')
    expect(hooks.hasHooks).toBe(false)

    // moveProject removes from group
    const moved = await window.api.projectGroups.moveProject({
      projectId: repos[0]!.id,
      groupId: null
    })
    expect(moved?.projectGroupId).toBeNull()

    // delete clears remaining repos' projectGroupId
    const deleted = await window.api.projectGroups.delete({ groupId: result.group!.id })
    expect(deleted).toBe(true)
    expect(await window.api.projectGroups.list()).toHaveLength(0)
    const afterDeleteRepos = await window.api.repos.list()
    expect(afterDeleteRepos.every((r) => (r.projectGroupId ?? null) === null)).toBe(true)
  })

  it('imports nested repos in separate mode without creating a group or hiding repos', async () => {
    setupWindowShim()
    const mock = createMultiRepoMockTransport()
    installHarpiaStudioApi(mock.transport)

    const result = await window.api.projectGroups.importNested({
      parentPath: '/repos/bidchex-repos',
      groupName: 'bidchex-repos',
      projectPaths: [
        '/repos/bidchex-repos/bidchex-backend',
        '/repos/bidchex-repos/bidchex-frontend'
      ],
      mode: 'separate'
    })

    expect(result.group).toBeUndefined()
    expect(result.importedCount).toBe(2)
    expect(result.failedCount).toBe(0)
    expect(await window.api.projectGroups.list()).toHaveLength(0)

    const repos = await window.api.repos.list()
    expect(repos).toHaveLength(2)
    expect(repos.every((r) => r.hiddenAt === undefined && (r.projectGroupId ?? null) === null)).toBe(
      true
    )
  })

  it('supports projects.create, update, deleteStandalone, probeMemberPath, and getMultiRepoStatus', async () => {
    setupWindowShim()
    const mock = createMultiRepoMockTransport()
    installHarpiaStudioApi(mock.transport)

    const created = await window.api.projects.create({
      displayName: 'Platform Workspace',
      badgeColor: '#3B82F6',
      shortCode: 'PLAT'
    })
    expect(created.isStandalone).toBe(true)
    expect(created.displayName).toBe('Platform Workspace')

    const updated = await window.api.projects.update({
      projectId: created.id,
      updates: {
        displayName: 'Platform Core',
        members: [
          {
            id: 'mem-1',
            displayName: 'bidchex-backend',
            kind: 'git',
            sourcePath: '/repos/bidchex-repos/bidchex-backend'
          }
        ]
      }
    })
    expect(updated?.displayName).toBe('Platform Core')
    expect(updated?.members).toHaveLength(1)

    const probed = await window.api.projects.probeMemberPath({
      path: '/repos/bidchex-repos/bidchex-backend'
    })
    expect(probed.kind).toBe('git')
    expect(probed.gitRemoteIdentity?.canonicalKey).toBe('github.com/bidchex/bidchex-backend')

    const status = await window.api.projects.getMultiRepoStatus({
      workspaceRoot: '/repos/bidchex-repos',
      discoverNested: true,
      maxDepth: 2
    })
    expect(status.workspaceRoot).toBe('/repos/bidchex-repos')
    expect(status.totalChangedFiles).toBe(1)
    expect(status.repositories[0]?.branch).toBe('main')

    const deleted = await window.api.projects.deleteStandalone({ projectId: created.id })
    expect(deleted?.id).toBe(created.id)
    const remaining = await window.api.projects.list()
    expect(remaining.some((p) => p.id === created.id)).toBe(false)
  })
})
