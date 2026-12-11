import { afterEach, describe, expect, it, vi } from 'vitest'
import { BinaryOpcode, type HarpiaTransport } from '@harpia/protocol'
import { HarpiaRuntimeClient, joinWorkspacePath } from './harpia-runtime-client'
import { installHarpiaStudioApi } from './install-harpia-api'
import { harpiaTelemetry } from './harpia-telemetry'
import {
  attachStudioUiCommandBridge,
  executeStudioUiCommand,
  type StudioUiCommandStoreTarget
} from './StudioAppRoot'
import { validateAutomationListResponse } from '../shared/automations/ownership/automation-list-response'

type CallHandler = (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    keys: () => Array.from(store.keys())
  }
}

function createWave3cMockRuntime(handler: CallHandler, kind: 'websocket' | 'tauri' = 'websocket') {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const topicListeners = new Map<string, Set<(event: unknown) => void>>()

  const transport = {
    kind,
    endpointLabel: `wave3c-${kind}`,
    call: async <TResult,>(method: string, params?: unknown): Promise<TResult> => {
      const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      calls.push({ method, params: p })
      return (await handler(method, p)) as TResult
    },
    subscribe: (topic: string, listener: (event: unknown) => void) => {
      let set = topicListeners.get(topic)
      if (!set) {
        set = new Set()
        topicListeners.set(topic, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    echoBinaryFrame: async () => ({
      channelId: 0,
      opcode: BinaryOpcode.Data,
      payload: new Uint8Array()
    }),
    systemInfo: async () => ({ os: 'linux', arch: 'x86_64', version: '0.1.0' }),
    ping: async () => ({ ok: true })
  } as unknown as HarpiaTransport

  const client = new HarpiaRuntimeClient({
    transport,
    environmentId: 'harpia-local'
  })

  const emit = (topic: string, payload: Record<string, unknown>) => {
    const evt = { topic, payload }
    for (const fn of topicListeners.get(topic) ?? []) fn(evt)
    for (const fn of topicListeners.get('*') ?? []) fn(evt)
  }

  return { transport, client, calls, emit }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Wave 3C: P-IDE-08 Automations contracts', () => {
  it('validates automation.list against validateAutomationListResponse and wires CRUD + runNow', async () => {
    const specs: Array<Record<string, unknown>> = [
      {
        id: 'auto-1',
        name: 'Nightly lint',
        enabled: true,
        scheduleKind: 'cron',
        cronExpr: '0 2 * * *',
        targetWorkspaceId: 'ws-1',
        prompt: 'Run cargo clippy',
        createdAtMs: 1_700_000_000_000,
        lastRunAtMs: 1_700_000_500_000
      }
    ]

    const mock = createWave3cMockRuntime((method, p) => {
      if (method === 'project.list') {
        return [{ id: 'proj-1', name: 'Harpia', rootPath: '/repo', kind: 'git' }]
      }
      if (method === 'workspace.list') {
        return [
          {
            id: 'ws-1',
            projectId: 'proj-1',
            name: 'main',
            path: '/repo',
            branch: 'main',
            isSleeping: false,
            updatedAtMs: 1_700_000_000_000
          }
        ]
      }
      if (method === 'automation.list') return specs
      if (method === 'automation.create') {
        const created = {
          id: 'auto-2',
          name: p.name,
          enabled: true,
          scheduleKind: p.scheduleKind ?? 'cron',
          cronExpr: p.cronExpr ?? null,
          targetWorkspaceId: p.targetWorkspaceId ?? null,
          prompt: p.prompt,
          createdAtMs: 1_700_000_100_000,
          lastRunAtMs: null
        }
        specs.push(created)
        return created
      }
      if (method === 'automation.update') {
        const idx = specs.findIndex((s) => s.id === p.id)
        specs[idx] = { ...specs[idx], ...p }
        return specs[idx]
      }
      if (method === 'automation.runNow') {
        return {
          id: 'run-99',
          automationId: p.id,
          status: 'running',
          triggerSummary: 'Manual run',
          startedAtMs: 1_700_000_900_000,
          finishedAtMs: null
        }
      }
      if (method === 'automation.delete') {
        return { deleted: true }
      }
      return { ok: true }
    })

    // Prime workspace index so targetWorkspaceId resolves projectId
    await mock.client.call('worktree.list', {})

    const listRes = await mock.client.call('automation.list', { selector: { kind: 'self' } })
    expect(listRes.ok).toBe(true)
    if (listRes.ok) {
      const validated = validateAutomationListResponse(listRes.result, { kind: 'self' })
      expect(validated.ok).toBe(true)
      if (validated.ok) {
        expect(validated.invalidRows).toBe(0)
        expect(validated.result.automations).toHaveLength(1)
        expect(validated.result.items[0].selector).toEqual({ kind: 'self' })
        expect((validated.result.automations[0] as unknown as Record<string, unknown>).status).toBe(
          'ACTIVE'
        )
        expect(validated.result.automations[0].projectId).toBe('proj-1')
      }
    }

    const orphanRes = await mock.client.call('automation.list', { selector: { kind: 'orphan' } })
    expect(orphanRes.ok).toBe(true)
    if (orphanRes.ok) {
      const validated = validateAutomationListResponse(orphanRes.result, { kind: 'orphan' })
      expect(validated.ok).toBe(true)
      if (validated.ok) {
        expect(validated.invalidRows).toBe(0)
        expect(validated.result.automations).toEqual([])
      }
    }

    const createRes = await mock.client.call('automation.create', {
      name: 'Morning audit',
      prompt: 'Check PRs',
      rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
      repo: 'id:proj-1',
      workspace: 'id:proj-1::/repo',
      destination: { kind: 'self' }
    })
    expect(createRes.ok).toBe(true)
    if (createRes.ok) {
      const envelope = createRes.result as { automation: Record<string, unknown> }
      expect(envelope.automation.id).toBe('auto-2')
      expect(envelope.automation.name).toBe('Morning audit')
      expect(envelope.automation.status).toBe('ACTIVE')
    }
    const rustCreate = mock.calls.find((c) => c.method === 'automation.create')
    expect(rustCreate?.params.targetWorkspaceId).toBe('ws-1')

    const updateRes = await mock.client.call('automation.update', {
      id: 'auto-1',
      updates: { enabled: false, name: 'Paused lint' }
    })
    expect(updateRes.ok).toBe(true)
    if (updateRes.ok) {
      const envelope = updateRes.result as { automation: Record<string, unknown> }
      expect(envelope.automation.enabled).toBe(false)
      expect(envelope.automation.status).toBe('PAUSED')
    }

    const showRes = await mock.client.call('automation.show', { id: 'auto-1' })
    expect(showRes.ok).toBe(true)
    if (showRes.ok) {
      const envelope = showRes.result as { automation: Record<string, unknown> }
      expect(envelope.automation.id).toBe('auto-1')
    }

    const runRes = await mock.client.call('automation.runNow', { id: 'auto-1' })
    expect(runRes.ok).toBe(true)
    expect(mock.calls.some((c) => c.method === 'automation.runNow' && c.params.id === 'auto-1')).toBe(
      true
    )
    expect(mock.calls.some((c) => c.method === 'automation.tick')).toBe(false)
    if (runRes.ok) {
      const envelope = runRes.result as { run: Record<string, unknown> }
      expect(envelope.run.id).toBe('run-99')
      expect(envelope.run.status).toBe('dispatched')
    }

    const delRes = await mock.client.call('automation.delete', { id: 'auto-2' })
    expect(delRes.ok).toBe(true)
    if (delRes.ok) {
      expect(delRes.result).toEqual({ ok: true, deleted: true })
    }
  })
})

describe('Wave 3C: P-IDE-09 AI Memory contracts', () => {
  it('maps listPages, search (array), readPage, writePage, deletePage, runMaintenance, and bootstrap snapshot', async () => {
    const pages = new Map<string, Record<string, unknown>>([
      [
        'arch',
        {
          slug: 'arch',
          title: 'Architecture',
          projectId: null,
          tags: ['core'],
          contentMd: '# Architecture\nPure Rust core.',
          sha256: 'abc',
          updatedAtMs: 1_700_000_000_000
        }
      ]
    ])

    const mock = createWave3cMockRuntime((method, p) => {
      if (method === 'memory.list') return Array.from(pages.values())
      if (method === 'memory.search') {
        return [
          { slug: 'arch', title: 'Architecture', snippet: 'Pure Rust core.', score: 42 }
        ]
      }
      if (method === 'memory.read') return pages.get(String(p.slug)) ?? null
      if (method === 'memory.write') {
        const rec = {
          slug: String(p.slug),
          title: String(p.title),
          projectId: p.projectId ?? null,
          tags: p.tags ?? [],
          contentMd: String(p.contentMd ?? ''),
          sha256: 'def',
          updatedAtMs: 1_700_000_123_000
        }
        pages.set(rec.slug, rec)
        return rec
      }
      if (method === 'memory.delete') {
        const existed = pages.delete(String(p.slug))
        return { deleted: existed }
      }
      if (method === 'memory.lint') {
        return { totalPages: pages.size, emptyPages: [], duplicateTitles: [] }
      }
      return { ok: true }
    })

    const snapRes = await mock.client.call('aiMemory.getBootstrapSnapshot', {})
    expect(snapRes.ok).toBe(true)
    if (snapRes.ok) {
      const snap = snapRes.result as {
        status: Record<string, unknown>
        config: Record<string, unknown>
        providers: Array<{ capabilities: Record<string, boolean> }>
      }
      expect(snap.status.providerName).toBe('Harpia Memory')
      expect(snap.status.pageCount).toBe(1)
      expect(snap.config.projectLinks).toEqual({})
      expect(snap.providers[0].capabilities.supportsPages).toBe(true)
      expect(snap.providers[0].capabilities.supportsCreateEdit).toBe(true)
      expect(snap.providers[0].capabilities.supportsDeleteRestore).toBe(true)
    }

    const listRes = await mock.client.call('aiMemory.listPages', {})
    expect(listRes.ok).toBe(true)
    if (listRes.ok) {
      const list = listRes.result as Array<Record<string, unknown>>
      expect(list).toHaveLength(1)
      expect(list[0].path).toBe('arch.md')
      expect(typeof list[0].updatedAt).toBe('string')
      expect(String(list[0].updatedAt)).toContain('T')
    }

    const searchRes = await mock.client.call('aiMemory.search', { query: 'Rust' })
    expect(searchRes.ok).toBe(true)
    if (searchRes.ok) {
      const hits = searchRes.result as Array<Record<string, unknown>>
      expect(hits).toHaveLength(1)
      expect(hits[0].path).toBe('arch.md')
      expect(hits[0].score).toBe(42)
    }

    const writeRes = await mock.client.call('aiMemory.writePage', {
      path: 'notes/setup.md',
      title: 'Setup',
      content: 'Run pnpm verify'
    })
    expect(writeRes.ok).toBe(true)
    if (writeRes.ok) {
      const detail = writeRes.result as Record<string, unknown>
      expect(detail.path).toBe('notes/setup.md')
      expect(detail.rawMarkdown).toBe('Run pnpm verify')
      expect(detail.kind).toBe('note')
      expect(typeof detail.updatedAt).toBe('string')
    }

    const readRes = await mock.client.call('aiMemory.readPage', { path: 'notes/setup.md' })
    expect(readRes.ok).toBe(true)
    if (readRes.ok) {
      const detail = readRes.result as Record<string, unknown>
      expect(detail.content).toBe('Run pnpm verify')
      expect(detail.rawMarkdown).toBe('Run pnpm verify')
    }

    const lintRes = await mock.client.call('aiMemory.runMaintenance', { action: 'lint' })
    expect(lintRes.ok).toBe(true)
    if (lintRes.ok) {
      const maint = lintRes.result as Record<string, unknown>
      expect(maint.ok).toBe(true)
      expect(maint.action).toBe('lint')
      expect(typeof maint.output).toBe('string')
      expect(maint.report).toBeDefined()
    }

    const delRes = await mock.client.call('aiMemory.deletePage', { path: 'notes/setup.md' })
    expect(delRes.ok).toBe(true)
    expect(mock.calls.some((c) => c.method === 'memory.delete' && c.params.slug === 'notes/setup')).toBe(
      true
    )
    expect(pages.has('notes/setup')).toBe(false)
  })
})

describe('Wave 3C: Workspace cleanup, envelopes, workspacePorts, passthrough, cachedFetch, accounts, stats', () => {
  it('routes workspaceCleanup to workspace.cleanup, returns full workspacePorts.scan shape, and fixes envelopes', async () => {
    let failNextCall = true
    const mock = createWave3cMockRuntime((method, p) => {
      if (method === 'system.info') return { os: 'windows', arch: 'x86_64', version: '0.1.0' }
      if (method === 'project.list') {
        return [
          {
            id: 'proj-1',
            name: 'Demo',
            rootPath: 'C:\\Users\\dev\\demo',
            kind: 'git',
            createdAtMs: 1_700_000_000_000
          }
        ]
      }
      if (method === 'workspace.list') {
        return [
          {
            id: 'ws-1',
            projectId: 'proj-1',
            name: 'feat',
            displayName: 'Feature Branch',
            path: 'C:\\Users\\dev\\demo',
            branch: 'feat/x',
            isSleeping: true,
            isArchived: false,
            updatedAtMs: 1_700_000_555_000
          }
        ]
      }
      if (method === 'workspace.cleanup') {
        return {
          dryRun: Boolean(p.dryRun),
          removedIds: p.dryRun ? [] : ['ws-old'],
          heldIds: [],
          reclaimedBytes: 4096
        }
      }
      if (method === 'workspace.update') {
        return {
          id: p.id,
          projectId: 'proj-1',
          name: 'feat',
          displayName: p.displayName ?? 'Feature Branch',
          path: 'C:\\Users\\dev\\demo',
          branch: 'feat/x',
          isSleeping: false,
          isArchived: false,
          updatedAtMs: 1_700_000_999_000
        }
      }
      if (method === 'project.update') {
        return {
          id: p.id,
          name: p.name ?? 'Demo',
          rootPath: 'C:\\Users\\dev\\demo',
          kind: 'git',
          createdAtMs: 1_700_000_000_000
        }
      }
      if (method === 'project.add') {
        return {
          id: 'proj-2',
          name: p.name ?? 'NewApp',
          rootPath: p.rootPath,
          kind: 'git',
          createdAtMs: 1_700_000_000_000
        }
      }
      if (method === 'terminal.ports') {
        return [{ port: 3000, host: '0.0.0.0', pid: 4242, processName: 'node' }]
      }
      if (method === 'vault.cli.list') return []
      if (method === 'stats.summary') {
        return { totalAgentsSpawned: 4, totalPrsCreated: 7, totalAgentTimeMs: 9000 }
      }
      if (method === 'account.list') {
        return [
          {
            id: 'acc-1',
            provider: 'claude',
            label: 'work@company.com',
            homeDir: '/home/u',
            priority: 1,
            paused: false,
            isSystemDefault: true,
            createdAtMs: 1000,
            updatedAtMs: 2000
          }
        ]
      }
      if (method === 'file.listDir') {
        return [{ name: 'index.ts', isDir: false, isSymlink: false, sizeBytes: 512 }]
      }
      if (method === 'remote.ssh.list') {
        return [{ id: 'ssh-1', host: 'prod.example.com' }]
      }
      if (method === 'custom.nullable') return null
      if (method === 'custom.realError') {
        const e = new Error('Disk full') as Error & { code?: string }
        e.code = 'ENOSPC'
        throw e
      }
      if (method === 'bot.list') {
        if (failNextCall) {
          failNextCall = false
          throw new Error('temporary failure')
        }
        return { bots: [{ id: 'bot-1' }] }
      }
      return { ok: true }
    })

    // 1. workspaceCleanup -> workspace.cleanup (NOT workspace.cleanup.run)
    const scanRes = await mock.client.call('workspaceCleanup.scan', {})
    expect(scanRes.ok).toBe(true)
    expect(mock.calls.some((c) => c.method === 'workspace.cleanup')).toBe(true)
    expect(mock.calls.some((c) => c.method === 'workspace.cleanup.run')).toBe(false)

    // 2. preflight.check does not falsely claim gh authenticated
    const preflightRes = await mock.client.call('preflight.check', {})
    expect(preflightRes.ok).toBe(true)
    if (preflightRes.ok) {
      expect((preflightRes.result as { gh: { authenticated: boolean } }).gh.authenticated).toBe(false)
    }

    // 3. worktree.list maps Rust fields (isSleeping, displayName, updatedAtMs)
    const wtListRes = await mock.client.call('worktree.list', {})
    expect(wtListRes.ok).toBe(true)
    if (wtListRes.ok) {
      const wt = (wtListRes.result as { worktrees: Array<Record<string, unknown>> }).worktrees[0]
      expect(wt.isSlept).toBe(true)
      expect(wt.displayName).toBe('Feature Branch')
      expect(wt.lastActivityAt).toBe(1_700_000_555_000)
    }

    // 4. worktree.set & repo.update return { worktree } / { repo }
    const setRes = await mock.client.call('worktree.set', {
      worktree: 'id:proj-1::C:\\Users\\dev\\demo',
      displayName: 'Renamed'
    })
    expect(setRes.ok).toBe(true)
    if (setRes.ok) {
      expect((setRes.result as { worktree: { displayName: string } }).worktree.displayName).toBe(
        'Renamed'
      )
    }

    const repoUpd = await mock.client.call('repo.update', {
      repo: 'id:proj-1',
      updates: { displayName: 'Renamed Repo' }
    })
    expect(repoUpd.ok).toBe(true)
    if (repoUpd.ok) {
      expect((repoUpd.result as { repo: { displayName: string } }).repo.displayName).toBe(
        'Renamed Repo'
      )
    }

    const repoCreate = await mock.client.call('repo.create', {
      parentPath: 'C:\\Users\\dev',
      name: 'new-app'
    })
    expect(repoCreate.ok).toBe(true)
    if (repoCreate.ok) {
      expect((repoCreate.result as { repo: { path: string } }).repo.path).toBe(
        'C:\\Users\\dev\\new-app'
      )
    }

    // 5. workspacePorts.scan returns full WorkspacePortScanResult
    const portsRes = await mock.client.call('workspacePorts.scan', {})
    expect(portsRes.ok).toBe(true)
    if (portsRes.ok) {
      const scan = portsRes.result as {
        platform: string
        scannedAt: number
        ports: Array<Record<string, unknown>>
      }
      expect(scan.platform).toBe('win32')
      expect(typeof scan.scannedAt).toBe('number')
      expect(scan.ports[0]).toMatchObject({
        port: 3000,
        connectHost: 'localhost',
        kind: 'external'
      })
    }

    // 6. stats.summary maps totalPrsCreated -> totalPRsCreated
    const statsRes = await mock.client.call('stats.summary', {})
    expect(statsRes.ok).toBe(true)
    if (statsRes.ok) {
      expect((statsRes.result as { totalPRsCreated: number }).totalPRsCreated).toBe(7)
    }

    // 7. AgentAccountRecord maps label & isSystemDefault
    const accRes = await mock.client.call('accounts.list', {})
    expect(accRes.ok).toBe(true)
    if (accRes.ok) {
      const claude = (accRes.result as { claude: { activeAccountId: string | null; accounts: Array<{ email: string }> } }).claude
      expect(claude.activeAccountId).toBe('acc-1')
      expect(claude.accounts[0].email).toBe('work@company.com')
    }

    // 8. files.readDir uses sizeBytes and Windows path joining
    const dirRes = await mock.client.call('files.readDir', {
      worktree: 'ws-1',
      relativePath: 'src'
    })
    expect(dirRes.ok).toBe(true)
    if (dirRes.ok) {
      const entries = dirRes.result as Array<{ path: string; size: number }>
      expect(entries[0].size).toBe(512)
      expect(entries[0].path).toBe('C:\\Users\\dev\\demo\\src\\index.ts')
    }

    // 9. ssh.getState calls remote.ssh.list
    const sshRes = await mock.client.call('ssh.getState', {})
    expect(sshRes.ok).toBe(true)
    expect(mock.calls.some((c) => c.method === 'remote.ssh.list')).toBe(true)

    // 10. default: passthrough preserves ok(null) and real error codes/messages
    const nullRes = await mock.client.call('custom.nullable', {})
    expect(nullRes.ok).toBe(true)
    if (nullRes.ok) expect(nullRes.result).toBeNull()

    const errRes = await mock.client.call('custom.realError', {})
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) {
      expect(errRes.error.code).toBe('ENOSPC')
      expect(errRes.error.message).toBe('Disk full')
    }

    // 11. cachedFetch does not cache rejected promises (retry succeeds)
    // Use bots.list which goes through cachedFetch (rethrow on error tested via custom fetcher? Let's test system.info / bots)
    const firstSystemCheck = await mock.client.call('host.pwsh.isAvailable', {})
    expect(firstSystemCheck.ok).toBe(true)
    if (firstSystemCheck.ok) expect(firstSystemCheck.result).toBe(true)
  })

  it('does not cache rejected promises in cachedFetch', async () => {
    let attempts = 0
    const mock = createWave3cMockRuntime((method) => {
      if (method === 'system.info') {
        attempts += 1
        if (attempts === 1) {
          throw new Error('transient backend startup error')
        }
        return { os: 'linux', arch: 'x86_64', version: '0.1.0' }
      }
      return { ok: true }
    })

    const first = await mock.client.call('status.get', {})
    expect(first.ok).toBe(false)

    const second = await mock.client.call('status.get', {})
    expect(second.ok).toBe(true)
    expect(attempts).toBe(2)
  })
})

describe('Wave 3C: Cross-platform paths, files.watch, telemetry, Tauri OS bridge, ui.command', () => {
  it('joinWorkspacePath handles POSIX, Windows drive, and UNC paths cleanly', () => {
    expect(joinWorkspacePath('/home/dev/repo', 'src/index.ts')).toBe('/home/dev/repo/src/index.ts')
    expect(joinWorkspacePath('/home/dev/repo/', '/src/index.ts')).toBe('/home/dev/repo/src/index.ts')
    expect(joinWorkspacePath('C:\\Users\\dev\\repo', 'src/app.ts')).toBe(
      'C:\\Users\\dev\\repo\\src\\app.ts'
    )
    expect(joinWorkspacePath('C:\\Users\\dev\\repo\\', 'a/b/c.ts')).toBe(
      'C:\\Users\\dev\\repo\\a\\b\\c.ts'
    )
    expect(joinWorkspacePath('\\\\server\\share\\repo', 'dir/file.txt')).toBe(
      '\\\\server\\share\\repo\\dir\\file.txt'
    )
  })

  it('wires files.watch subscription to Rust fs.changed push events', async () => {
    const mock = createWave3cMockRuntime((method) => {
      if (method === 'project.list') {
        return [{ id: 'proj-1', name: 'Demo', rootPath: '/repo', kind: 'git' }]
      }
      if (method === 'workspace.list') {
        return [{ id: 'ws-1', projectId: 'proj-1', name: 'main', path: '/repo' }]
      }
      return { ok: true }
    })

    await mock.client.call('worktree.list', {})

    const frames: unknown[] = []
    const sub = await mock.client.subscribe(
      'files.watch',
      { worktree: 'ws-1' },
      {
        onResponse: (resp) => {
          if (resp.ok) frames.push(resp.result)
        }
      }
    )

    mock.emit('fs.changed', { workspaceId: 'ws-1', paths: ['src/main.ts'], kind: 'watch' })
    expect(frames).toEqual([
      {
        worktreePath: '/repo',
        events: [{ kind: 'update', absolutePath: '/repo/src/main.ts' }]
      }
    ])

    sub.unsubscribe()
    mock.client.close()
  })

  it('sends status instead of ok in telemetry.ingest and re-queues failed batches boundedly', async () => {
    let shouldFail = true
    const ingestedBatches: Array<Array<Record<string, unknown>>> = []
    const mock = createWave3cMockRuntime((method, p) => {
      if (method === 'telemetry.ingest') {
        if (shouldFail) {
          throw new Error('backend starting')
        }
        ingestedBatches.push(p.items as Array<Record<string, unknown>>)
        return { accepted: (p.items as unknown[]).length }
      }
      return { ok: true }
    })

    harpiaTelemetry.init(mock.transport)
    await harpiaTelemetry.clear()
    harpiaTelemetry.recordLog({
      level: 'error',
      domain: 'rpc',
      event: 'test.event',
      message: 'Something failed',
      ok: false
    })

    // First flush fails -> batch is re-queued
    await harpiaTelemetry.flush()
    expect(ingestedBatches).toHaveLength(0)

    // Second flush succeeds -> re-queued item delivered with `status: 'error'` and no `ok` field
    shouldFail = false
    await harpiaTelemetry.flush()
    expect(ingestedBatches).toHaveLength(1)
    expect(ingestedBatches[0][0].status).toBe('error')
    expect('ok' in ingestedBatches[0][0]).toBe(false)
  })

  it('wires Tauri OS commands, onboarding.get, uiState.get/save, profiles, and settings.mutateAgentLaunch in installHarpiaStudioApi', async () => {
    const tauriInvokes: Array<{ cmd: string; args?: Record<string, unknown> }> = []
    const storage = createMemoryStorage()
    const savedSettings: Record<string, unknown> = {
      agentLaunch: {
        defaultTuiAgent: 'claude',
        agentDefaultArgs: { claude: '--verbose' }
      }
    }
    let uiStateRev = 1
    let uiStateVal: Record<string, unknown> = { sidebarWidth: 280 }

    const mock = createWave3cMockRuntime((method, p) => {
      if (method === 'uiState.get') {
        return { key: p.key, value: uiStateVal, revision: uiStateRev, updatedAtMs: Date.now() }
      }
      if (method === 'uiState.save') {
        uiStateRev += 1
        uiStateVal = (p.value ?? {}) as Record<string, unknown>
        return { key: p.key, revision: uiStateRev, updatedAtMs: Date.now() }
      }
      if (method === 'settings.get') return { entries: { ...savedSettings } }
      if (method === 'settings.set') {
        savedSettings[String(p.key)] = p.value
        return { key: p.key, updatedAtMs: Date.now() }
      }
      if (method === 'profile.list') {
        return {
          activeProfileId: 'default',
          profiles: [{ id: 'default', name: 'Personal', createdAtMs: 1000 }]
        }
      }
      if (method === 'profile.create') {
        return { id: String(p.id), name: String(p.name ?? p.id), createdAtMs: 2000 }
      }
      if (method === 'profile.switch') {
        return { activeProfileId: String(p.id), profiles: [] }
      }
      return { ok: true }
    }, 'tauri')

    const originalWindow = (globalThis as { window?: unknown }).window
    const fakeWindow: Record<string, unknown> = {
      location: { origin: 'tauri://localhost', pathname: '/' },
      localStorage: storage,
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          tauriInvokes.push({ cmd, args })
          if (cmd === 'harpia_pick_folder') return '/picked/folder'
          if (cmd === 'harpia_pick_file') return ['/picked/file.png']
          if (cmd === 'harpia_clipboard_read_image') {
            return { base64: 'aGVsbG8=', mimeType: 'image/png' }
          }
          if (cmd === 'harpia_window_is_maximized') return false
          return { ok: true }
        }
      }
    }
    ;(globalThis as { window?: unknown }).window = fakeWindow
    try {
      installHarpiaStudioApi(mock.transport)
      const api = fakeWindow.api as Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>

      // onboarding.get exists and returns dismissed state
      const onb = (await api.onboarding.get()) as { checklist: { dismissed: boolean } }
      expect(onb.checklist.dismissed).toBe(true)

      // ui.get / ui.set wire to Rust uiState.get / uiState.save and single harpia.ui.state key
      const ui1 = (await api.ui.get()) as Record<string, unknown>
      expect(ui1.sidebarWidth).toBe(280)
      await api.ui.set({ sidebarOpen: false })
      expect(mock.calls.some((c) => c.method === 'uiState.save')).toBe(true)
      expect(storage.keys()).toContain('harpia.ui.state')
      expect(storage.keys()).not.toContain('orca.web.ui.v1')

      // Tauri OS commands
      expect(await api.shell.pickDirectory({})).toBe('/picked/folder')
      expect(await api.shell.pickImage({})).toBe('/picked/file.png')
      await api.shell.openInFileManager('/tmp')
      await api.shell.openInExternalEditor({ path: '/tmp/a.ts', command: 'code' })
      await api.shell.openUrl('https://getharpia.dev')
      await api.notifications.show({ title: 'Done', body: 'Build passed' })
      expect(await api.clipboard.readImage()).toEqual({ base64: 'aGVsbG8=', mimeType: 'image/png' })
      await api.app.quit()

      const cmds = tauriInvokes.map((x) => x.cmd)
      expect(cmds).toContain('harpia_pick_folder')
      expect(cmds).toContain('harpia_pick_file')
      expect(cmds).toContain('harpia_open_in_file_manager')
      expect(cmds).toContain('harpia_open_in_external_editor')
      expect(cmds).toContain('harpia_open_url')
      expect(cmds).toContain('harpia_send_notification')
      expect(cmds).toContain('harpia_clipboard_read_image')
      expect(cmds).toContain('harpia_app_quit')

      // profiles -> Rust profile.*
      const profs = (await api.orcaProfiles.list()) as { activeProfileId: string }
      expect(profs.activeProfileId).toBe('default')
      await api.orcaProfiles.createLocal({ name: 'Work' })
      expect(mock.calls.some((c) => c.method === 'profile.create')).toBe(true)

      // settings.mutateAgentLaunch preserves sibling keys in current.entries.agentLaunch
      await api.settings.mutateAgentLaunch({ agentDefaultArgs: { codex: '--fast' } })
      const launch = (await api.settings.getAgentLaunch()) as {
        defaultTuiAgent: string
        agentDefaultArgs: Record<string, string>
      }
      expect(launch.defaultTuiAgent).toBe('claude')
      expect(launch.agentDefaultArgs.claude).toBe('--verbose')
      expect(launch.agentDefaultArgs.codex).toBe('--fast')
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = originalWindow
      }
    }
  })

  it('executes ui.command push events in StudioAppRoot bridge and sends ui.command.ack', () => {
    const storeCalls: string[] = []
    const store: StudioUiCommandStoreTarget = {
      setActiveView: (v) => storeCalls.push(`view:${v}`),
      setActiveWorktree: (id) => storeCalls.push(`ws:${id}`),
      goBackWorktree: () => storeCalls.push('back'),
      goForwardWorktree: () => storeCalls.push('forward'),
      setSidebarOpen: (o) => storeCalls.push(`sidebar:${o}`),
      setSidebarWidth: (w) => storeCalls.push(`width:${w}`),
      openSettingsPage: () => storeCalls.push('settings:open'),
      closeSettingsPage: () => storeCalls.push('settings:close'),
      openModal: (m) => storeCalls.push(`modal:${m}`),
      closeModal: () => storeCalls.push('modal:close')
    }

    expect(executeStudioUiCommand({ kind: 'setActiveView', view: 'workspace' }, store)).toEqual({
      ok: true
    })
    expect(executeStudioUiCommand({ kind: 'setActiveView', view: 'bogus' }, store).ok).toBe(false)

    const mock = createWave3cMockRuntime(() => ({ ok: true }))
    const unsub = attachStudioUiCommandBridge(mock.transport, () => store)
    mock.emit('ui.command', {
      commandId: 'cmd-1',
      action: { kind: 'openSettings', tab: null },
      callerKind: 'cli',
      callerAgent: null
    })
    expect(storeCalls).toContain('settings:open')
    expect(
      mock.calls.some(
        (c) => c.method === 'ui.command.ack' && c.params.commandId === 'cmd-1' && c.params.ok === true
      )
    ).toBe(true)
    unsub()
  })

  it('coalesces concurrent ui.set writes, skips identical snapshots, and suppresses ui.state.changed self-echoes', async () => {
    let rev = 1
    let activeSaves = 0
    let maxConcurrentSaves = 0
    let saveCount = 0
    const mock = createWave3cMockRuntime((method) => {
      if (method === 'uiState.save') {
        activeSaves += 1
        maxConcurrentSaves = Math.max(maxConcurrentSaves, activeSaves)
        saveCount += 1
        rev += 1
        const nextRev = rev
        // Simulate Rust emitting ui.state.changed echo while save is in flight
        mock.emit('ui.state.changed', { key: 'studio.ui', revision: nextRev })
        activeSaves -= 1
        return { key: 'studio.ui', revision: nextRev, updatedAtMs: Date.now() }
      }
      return { ok: true }
    })

    const externalEvents: Array<Record<string, unknown>> = []
    const unsub = mock.client.onUiStateChanged((payload) => {
      externalEvents.push(payload)
    })

    // Fire 30 concurrent ui.set calls; single-flight coalescing must keep concurrency <= 1 and batch writes.
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => mock.client.call('ui.set', { counter: i }))
    )
    expect(maxConcurrentSaves).toBe(1)
    expect(saveCount).toBeLessThanOrEqual(3)
    expect(externalEvents).toHaveLength(0)

    // Identical snapshot must be a pure no-op (0 additional uiState.save RPCs).
    const beforeNoop = saveCount
    await mock.client.call('ui.set', { counter: 29 })
    expect(saveCount).toBe(beforeNoop)

    // External revision update (e.g. from CLI) must still reach listeners.
    mock.emit('ui.state.changed', { key: 'studio.ui', revision: rev + 10 })
    expect(externalEvents).toHaveLength(1)
    expect(externalEvents[0]?.revision).toBe(rev + 10)

    unsub()
    mock.client.close()
  })
})
