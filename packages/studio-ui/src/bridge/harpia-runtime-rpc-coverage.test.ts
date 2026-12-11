import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HarpiaTransport } from '@harpia/protocol'
import { HarpiaRuntimeClient } from './harpia-runtime-client'
import {
  HARPIA_FEATURE_HUBS,
  SETTINGS_HUB_DEFINITIONS,
  resolveHubIdForSection
} from '../renderer/src/components/settings/redesign/settings-hubs'

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkTsFiles(full, out)
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.includes('.test.') &&
      !entry.name.includes('.fixture.')
    ) {
      out.push(full)
    }
  }
  return out
}

function collectRendererRpcMethods(): string[] {
  const rendererRoot = path.resolve(__dirname, '../renderer/src')
  const files = walkTsFiles(rendererRoot)
  const methods = new Set<string>([
    'files.browseServerDir',
    'agentActivity.mark',
    'orchestration.sessionWorkers',
    'orchestration.workerApprovalsSubscribe',
    'vault.sandbox.status',
    'github.listWorkItems'
  ])
  const patterns = [
    /\b(?:callRuntime[A-Za-z]*|callActiveRuntime[A-Za-z]*|callAbortableRuntime[A-Za-z]*|callEnvironment[A-Za-z]*|sendRuntimeRequest|invokeRuntime|request)\s*(?:<[^>]*>)?\s*\(\s*(?:[^,\n]*,\s*)?['"]([a-z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_.-]+)['"]/g,
    /\bmethod:\s*['"]([a-z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_.-]+)['"]/g
  ]

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    for (const re of patterns) {
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(text)) !== null) {
        methods.add(m[1])
      }
    }
  }
  return [...methods].sort()
}

function collectRustCoreRpcMethods(): Set<string> {
  const libRsPath = path.resolve(__dirname, '../../../../crates/harpia-core/src/lib.rs')
  const text = fs.readFileSync(libRsPath, 'utf8')
  const methods = new Set<string>()
  const re = /^\s*"([a-zA-Z0-9_.-]+\.[a-zA-Z0-9_.-]+)"\s*=>/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    methods.add(m[1])
  }
  return methods
}

function createStrictRustTransport(): HarpiaTransport {
  const rustMethods = collectRustCoreRpcMethods()
  return {
    call: async (method: string) => {
      if (!rustMethods.has(method)) {
        throw new Error(`Unknown Rust RPC method: ${method}`)
      }
      if (method === 'file.browseHostDir') {
        return {
          resolvedPath: '/tmp',
          entries: [{ name: 'demo', isDirectory: true, isSymlink: false }],
          pathFlavor: 'posix'
        }
      }
      if (method === 'workspace.list' || method === 'project.list') {
        return []
      }
      return { ok: true }
    },
    subscribe: () => () => {},
    sendBinary: async () => new Uint8Array(),
    dispose: () => {}
  } as unknown as HarpiaTransport
}

describe('HarpiaRuntimeClient full RPC coverage audit', () => {
  it('handles files.browseServerDir through file.browseHostDir', async () => {
    const client = new HarpiaRuntimeClient({
      transport: createStrictRustTransport(),
      environmentId: 'harpia-local'
    })
    const res = await client.call('files.browseServerDir', { path: '/tmp' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect((res.result as { resolvedPath: string }).resolvedPath).toBe('/tmp')
    }
  })

  it('never returns method_not_found or missing _meta.runtimeId for ANY RPC method called across studio-ui', async () => {
    const client = new HarpiaRuntimeClient({
      transport: createStrictRustTransport(),
      environmentId: 'harpia-local'
    })
    const allMethods = collectRendererRpcMethods()
    expect(allMethods.length).toBeGreaterThan(400)

    const unimplemented: string[] = []
    const missingMeta: string[] = []
    for (const method of allMethods) {
      const res = (await client.call(method, {})) as {
        id?: string
        ok: boolean
        error?: { code?: string }
        _meta?: { runtimeId?: string }
      }
      if (!res.ok && res.error?.code === 'method_not_found') {
        unimplemented.push(method)
      }
      if (typeof res.id !== 'string' || typeof res._meta?.runtimeId !== 'string') {
        missingMeta.push(method)
      }
    }

    expect(unimplemented).toEqual([])
    expect(missingMeta).toEqual([])
  })

  it('deduplicates concurrent hot-path reads and invalidates caches immediately on mutations', async () => {
    const counts = new Map<string, number>()
    const transport = {
      call: async (method: string) => {
        counts.set(method, (counts.get(method) ?? 0) + 1)
        if (method === 'system.info') return { os: 'linux', arch: 'x86_64', version: '0.1.0' }
        if (method === 'skills.list') return []
        if (method === 'agent.catalog') return [{ id: 'claude', name: 'Claude Code' }]
        if (method === 'agent.installed') {
          return [{ definition: { id: 'claude', name: 'Claude Code' }, installed: true, resolvedPath: '/usr/bin/claude' }]
        }
        if (method === 'settings.get') return { entries: { theme: 'dark' } }
        if (method === 'project.list' || method === 'workspace.list') return []
        if (method === 'bot.list') return { bots: [] }
        return { ok: true }
      },
      subscribe: () => () => {},
      sendBinary: async () => new Uint8Array(),
      dispose: () => {}
    } as unknown as HarpiaTransport

    const client = new HarpiaRuntimeClient({
      transport,
      environmentId: 'harpia-local'
    })

    // Concurrent startup storm: 5x status.get, 4x skills.discover, 3x skills.planBundledOrca, 4x settings.get, 3x bots.list
    await Promise.all([
      client.call('status.get'),
      client.call('status.get'),
      client.call('status.get'),
      client.call('skills.discover'),
      client.call('skills.discover'),
      client.call('skills.discover'),
      client.call('skills.planBundledOrca', { scope: 'global' }),
      client.call('skills.planBundledOrca', { scope: 'global' }),
      client.call('settings.get'),
      client.call('settings.get'),
      client.call('repo.list'),
      client.call('repo.list'),
      client.call('bots.list'),
      client.call('bots.list')
    ])

    expect(counts.get('system.info')).toBe(1)
    expect(counts.get('skills.list')).toBe(1)
    expect(counts.get('agent.installed')).toBe(1)
    expect(counts.get('settings.get')).toBe(1)
    expect(counts.get('project.list')).toBe(1)
    expect(counts.get('workspace.list')).toBe(1)
    expect(counts.get('bot.list')).toBe(1)

    // Mutation must invalidate settings cache immediately
    await client.call('settings.set', { key: 'theme', value: 'light' })
    expect(counts.get('settings.get')).toBe(2)

    // Mutation must invalidate skills cache immediately
    await client.call('skills.executeBundledOrca', { names: ['orchestration'] })
    await client.call('skills.discover')
    expect(counts.get('skills.list')).toBe(2)
  })

  it('returns typed accounts arrays for accounts.list, accounts.subscribe, and accounts.antigravity* RPCs', async () => {
    const client = new HarpiaRuntimeClient({
      transport: createStrictRustTransport(),
      environmentId: 'harpia-local'
    })

    const listRes = await client.call('accounts.list', { refreshUsage: false })
    expect(listRes.ok).toBe(true)
    if (listRes.ok) {
      const snap = listRes.result as {
        claude: { accounts: unknown[] }
        codex: { accounts: unknown[] }
        rateLimits: { antigravity: unknown }
      }
      expect(Array.isArray(snap.claude.accounts)).toBe(true)
      expect(Array.isArray(snap.codex.accounts)).toBe(true)
      expect(snap.rateLimits).toBeDefined()
      expect('antigravity' in snap.rateLimits).toBe(true)
    }

    for (const method of [
      'accounts.antigravityList',
      'accounts.antigravityReadCurrent',
      'accounts.antigravitySelect',
      'accounts.antigravityRemove',
      'accounts.antigravityReorder',
      'accounts.selectClaude',
      'accounts.removeClaude',
      'accounts.selectCodex',
      'accounts.selectCodexForTarget',
      'accounts.removeCodex'
    ]) {
      const res = await client.call(method, { target: { runtime: 'host' }, accountId: 'acc-1' })
      expect(res.ok).toBe(true)
      if (res.ok) {
        const payload = res.result as { accounts?: unknown[] }
        expect(Array.isArray(payload.accounts), `${method} must return accounts array`).toBe(true)
      }
    }

    const snapshots: unknown[] = []
    await client.subscribe('accounts.subscribe', null, {
      onResponse: (resp) => snapshots.push(resp)
    })
    expect(snapshots.length).toBe(1)
    const first = snapshots[0] as {
      ok: boolean
      result?: { type: string; snapshot?: { claude?: { accounts?: unknown[] } } }
    }
    expect(first.ok).toBe(true)
    expect(first.result?.type).toBe('snapshot')
    expect(Array.isArray(first.result?.snapshot?.claude?.accounts)).toBe(true)
  })
})

describe('Settings hubs one-by-one integrity audit', () => {
  it('maps every hub section back to its own hub with zero orphans', () => {
    const allHubs = [...HARPIA_FEATURE_HUBS, ...SETTINGS_HUB_DEFINITIONS]
    expect(allHubs.length).toBeGreaterThanOrEqual(15)

    for (const hub of allHubs) {
      for (const sectionId of hub.sectionIds) {
        expect(resolveHubIdForSection(sectionId)).toBe(hub.id)
      }
      if (hub.defaultDetailSectionId) {
        expect(hub.sectionIds).toContain(hub.defaultDetailSectionId)
      }
    }
  })
})
