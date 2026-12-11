import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http, { type Server as HttpServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocketTransport } from '@harpia/protocol'
import {
  getActiveHarpiaRuntimeClient,
  installHarpiaStudioApi
} from './install-harpia-api'
import type { HarpiaRuntimeClient } from './harpia-runtime-client'
import type { PreloadApi } from '../preload/api-types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../../..')

function findHarpiaBinary(): string | null {
  const candidates = [
    path.join(REPO_ROOT, 'target/debug/harpia'),
    path.join(REPO_ROOT, 'target/release/harpia')
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

const HARPIA_BIN = findHarpiaBinary()

// Real 1x1 red PNG bytes
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function initGitRepo(repoDir: string, initialFiles: Record<string, string>): void {
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'roundtrip@harpia.local'], {
    cwd: repoDir,
    stdio: 'ignore'
  })
  execFileSync('git', ['config', 'user.name', 'Harpia Roundtrip'], {
    cwd: repoDir,
    stdio: 'ignore'
  })
  for (const [relPath, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, relPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'ignore' })
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, String(value))
    }
  }
}

function expectOk<T>(
  res: { ok: boolean; result?: T; error?: { code: string; message: string } },
  label: string
): T {
  if (!res.ok) {
    throw new Error(`${label} failed: ${JSON.stringify(res.error)}`)
  }
  return res.result as T
}

const describeIfBinary = HARPIA_BIN ? describe : describe.skip

describeIfBinary('Layer 2 Real-Boundary TS <-> Rust Round-Trip Suite (ZERO MOCKS)', () => {
  let tmpRoot = ''
  let profileDir = ''
  let homeDir = ''
  let demoRepoDir = ''
  let multiRootDir = ''
  let repoADir = ''
  let repoBDir = ''
  let serverProc: ChildProcess | null = null
  let loopbackServer: HttpServer | null = null
  let loopbackPort = 0
  let loopbackUrl = ''
  let transport: WebSocketTransport | null = null
  let client: HarpiaRuntimeClient
  let api: PreloadApi & {
    cliVault: PreloadApi['cliVault'] & {
      add: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
    }
    wakatime?: Record<string, (...args: unknown[]) => Promise<unknown>>
    globalRules?: Record<string, (...args: unknown[]) => Promise<unknown>>
    artifacts?: Record<string, (...args: unknown[]) => Promise<unknown>>
  }
  let originalWindow: unknown
  let originalLocalStorage: unknown

  let demoProjectId = ''
  let demoWorkspaceId = ''

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harpia-roundtrip-'))
    profileDir = path.join(tmpRoot, 'profile')
    homeDir = path.join(tmpRoot, 'home')
    const configDir = path.join(tmpRoot, 'config')
    const cacheDir = path.join(tmpRoot, 'cache')
    fs.mkdirSync(profileDir, { recursive: true })
    fs.mkdirSync(homeDir, { recursive: true })
    fs.mkdirSync(configDir, { recursive: true })
    fs.mkdirSync(cacheDir, { recursive: true })

    // Create real temp git repos
    demoRepoDir = path.join(tmpRoot, 'repos', 'demo-repo')
    initGitRepo(demoRepoDir, {
      'README.md': '# Demo Repo\nInitial line\n',
      'src/app.ts': 'export const value = 1\n',
      'conflict.txt': 'base line\n'
    })

    multiRootDir = path.join(tmpRoot, 'multi-root')
    repoADir = path.join(multiRootDir, 'repo-a')
    repoBDir = path.join(multiRootDir, 'repo-b')
    initGitRepo(repoADir, { 'a.txt': 'repo a\n' })
    initGitRepo(repoBDir, { 'b.txt': 'repo b\n' })

    // Start real loopback HTTP test server
    loopbackServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Harpia Loopback Test</title></head><body><h1>Hello Roundtrip</h1></body></html>')
    })
    await new Promise<void>((resolve, reject) => {
      loopbackServer!.once('error', reject)
      loopbackServer!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = loopbackServer.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind loopback HTTP server')
    }
    loopbackPort = addr.port
    loopbackUrl = `http://127.0.0.1:${loopbackPort}`

    // Spawn real compiled Rust harpia serve binary with isolated env
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      HARPIA_PROFILE_DIR: profileDir,
      HARPIA_HOME: profileDir,
      HARPIA_CHANNEL: 'dev',
      HARPIA_INSTANCE_DIR: profileDir,
      HARPIA_DEV_INSTANCE_DIR: profileDir,
      XDG_DATA_HOME: profileDir,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: cacheDir
    }
    delete childEnv.HARPIA_AUTH_TOKEN

    serverProc = spawn(HARPIA_BIN!, ['serve', '--host', '127.0.0.1', '--port', '0'], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const baseUrl = await new Promise<string>((resolve, reject) => {
      let stdoutBuf = ''
      let stderrBuf = ''
      const timer = setTimeout(() => {
        reject(
          new Error(`harpia serve startup timeout.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`)
        )
      }, 20_000)

      serverProc!.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8')
        const match = stdoutBuf.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
        if (match) {
          clearTimeout(timer)
          resolve(match[1])
        }
      })
      serverProc!.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8')
      })
      serverProc!.once('exit', (code) => {
        clearTimeout(timer)
        reject(
          new Error(`harpia serve exited early (${code}).\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`)
        )
      })
    })

    const wsUrl = `${baseUrl.replace(/^http:/, 'ws:')}/ws`
    transport = new WebSocketTransport(wsUrl)
    await transport.connect()

    // Install minimal browser window + localStorage shim and real window.api
    originalWindow = (globalThis as Record<string, unknown>).window
    originalLocalStorage = (globalThis as Record<string, unknown>).localStorage
    const storage = createMemoryStorage()
    const fakeWindow: Record<string, unknown> = {
      location: { origin: baseUrl, protocol: 'http:', host: new URL(baseUrl).host },
      localStorage: storage,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true
    }
    ;(globalThis as Record<string, unknown>).window = fakeWindow
    ;(globalThis as Record<string, unknown>).localStorage = storage

    installHarpiaStudioApi(transport)
    const activeClient = getActiveHarpiaRuntimeClient()
    if (!activeClient) {
      throw new Error('installHarpiaStudioApi did not register active HarpiaRuntimeClient')
    }
    client = activeClient
    api = fakeWindow.api as typeof api

    // Seed demo project + default workspace via real Rust RPC
    const addedProj = await transport.call<{ id?: string; project?: { id?: string } }>(
      'project.add',
      {
        rootPath: demoRepoDir,
        name: 'demo-repo',
        icon: null,
        groupName: null
      }
    )
    demoProjectId = String(addedProj?.id ?? addedProj?.project?.id ?? '')
    expect(demoProjectId.length).toBeGreaterThan(0)

    const workspaces = await transport.call<Array<{ id: string; projectId: string; path: string }>>(
      'workspace.list',
      {}
    )
    const demoWs = workspaces.find((w) => w.projectId === demoProjectId)
    expect(demoWs).toBeDefined()
    demoWorkspaceId = demoWs!.id
  }, 30_000)

  afterAll(async () => {
    try {
      transport?.close()
    } catch {
      // ignore
    }
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            serverProc?.kill('SIGKILL')
          } catch {
            // ignore
          }
          resolve()
        }, 3000)
        serverProc!.once('exit', () => {
          clearTimeout(t)
          resolve()
        })
      })
    }
    if (loopbackServer) {
      await new Promise<void>((resolve) => loopbackServer!.close(() => resolve()))
    }
    ;(globalThis as Record<string, unknown>).window = originalWindow
    ;(globalThis as Record<string, unknown>).localStorage = originalLocalStorage
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('[claim:vault-cli-and-apikey-roundtrip] CLI vault & API keys full CRUD, rename keeping env, reveal & metadata-only update', async () => {
    // 1. CLI Vault: add with project scope -> list -> update (rename keeping envSecrets) -> delete
    const cliAdded = (await api.cliVault.add({
      name: 'gh-prod-profile',
      provider: 'gh',
      executable: 'gh',
      accessMode: 'allow-readonly',
      dailyLimit: 40,
      envSecrets: { GH_TOKEN: 'ghp_roundtrip_secret_token_999' },
      scope: { kind: 'project', projectId: demoProjectId }
    })) as { ok: boolean; entry?: { id: string; name: string; fileNames: string[]; scope?: unknown }; message?: string }
    expect(cliAdded.ok, JSON.stringify(cliAdded)).toBe(true)
    const cliId = cliAdded.entry!.id
    expect(cliAdded.entry!.name).toBe('gh-prod-profile')
    expect(cliAdded.entry!.fileNames).toContain('GH_TOKEN')

    const cliListed = await api.cliVault.list()
    expect(cliListed.ok).toBe(true)
    if (cliListed.ok) {
      const found = cliListed.value.find((e) => e.id === cliId)
      expect(found).toBeDefined()
      expect(found!.name).toBe('gh-prod-profile')
      expect(found!.fileNames).toContain('GH_TOKEN')
      expect(found!.scope).toEqual({ kind: 'project', projectId: demoProjectId })
    }

    const cliUpdated = await api.cliVault.update({
      id: cliId,
      name: 'gh-prod-renamed',
      accessMode: 'ask',
      dailyLimit: 25,
      scope: { kind: 'project', projectId: demoProjectId }
    })
    expect(cliUpdated.ok, JSON.stringify(cliUpdated)).toBe(true)
    if (cliUpdated.ok) {
      expect(cliUpdated.entry.id).toBe(cliId)
      expect(cliUpdated.entry.name).toBe('gh-prod-renamed')
      expect(cliUpdated.entry.accessMode).toBe('ask')
      expect(cliUpdated.entry.dailyLimit).toBe(25)
      // Renaming must keep the sealed env keys!
      expect(cliUpdated.entry.fileNames).toContain('GH_TOKEN')
    }

    const cliDeleted = await api.cliVault.delete({ id: cliId })
    expect(cliDeleted.ok).toBe(true)

    // 2. API Keys: add -> list -> reveal -> update (metadata-only without value) -> reveal STILL returns original -> delete
    const originalSecret = 'sk_live_roundtrip_exact_match_42'
    const keyAdded = await api.apiKeys.add({
      name: 'STRIPE_ROUNDTRIP_KEY',
      service: 'Stripe',
      value: originalSecret,
      note: 'initial billing key',
      allowedHosts: ['api.stripe.com'],
      allowedMethods: ['GET', 'POST'],
      attach: { kind: 'header', header: 'Authorization', prefix: 'Bearer ' },
      envAllowed: true,
      envName: 'STRIPE_ROUNDTRIP_KEY',
      agentAccess: { mode: 'ask' },
      dailyLimit: 100,
      scope: { kind: 'global' }
    })
    expect(keyAdded.ok, JSON.stringify(keyAdded)).toBe(true)
    if (!keyAdded.ok) return
    const keyId = keyAdded.entry.id

    const keyListed = await api.apiKeys.list()
    expect(keyListed.ok).toBe(true)
    if (keyListed.ok) {
      const found = keyListed.value.find((k) => k.id === keyId)
      expect(found).toBeDefined()
      expect(found!.name).toBe('STRIPE_ROUNDTRIP_KEY')
      expect(found!.allowedHosts).toEqual(['api.stripe.com'])
    }

    const revealedBefore = await api.apiKeys.reveal({ id: keyId })
    expect(revealedBefore.ok, JSON.stringify(revealedBefore)).toBe(true)
    if (revealedBefore.ok) {
      expect(revealedBefore.value).toBe(originalSecret)
    }

    // Metadata-only update WITHOUT passing value!
    const keyUpdated = await api.apiKeys.update({
      id: keyId,
      name: 'STRIPE_ROUNDTRIP_KEY_RENAMED',
      service: 'Stripe Updated',
      allowedHosts: ['api.stripe.com', 'files.stripe.com'],
      allowedMethods: ['GET'],
      attach: { kind: 'header', header: 'Authorization', prefix: 'Bearer ' },
      envAllowed: true,
      envName: 'STRIPE_ROUNDTRIP_KEY_RENAMED',
      agentAccess: { mode: 'ask' },
      dailyLimit: 50,
      scope: { kind: 'global' }
    })
    expect(keyUpdated.ok, JSON.stringify(keyUpdated)).toBe(true)
    if (keyUpdated.ok) {
      expect(keyUpdated.entry.name).toBe('STRIPE_ROUNDTRIP_KEY_RENAMED')
      expect(keyUpdated.entry.allowedHosts).toEqual(['api.stripe.com', 'files.stripe.com'])
    }

    // Reveal MUST still return the original secret!
    const revealedAfter = await api.apiKeys.reveal({ id: keyId })
    expect(revealedAfter.ok, JSON.stringify(revealedAfter)).toBe(true)
    if (revealedAfter.ok) {
      expect(revealedAfter.value).toBe(originalSecret)
    }

    const keyDeleted = await api.apiKeys.delete({ id: keyId })
    expect(keyDeleted.ok).toBe(true)
  })

  it('[claim:vault-bulk-import-and-shield-roundtrip] bulk dotenv import (global/project/folder + BOM + lowercase), shield mode & Cursor hooks schema, sandbox status & shield config', async () => {
    const rawGlobal = '\uFEFFGLOBAL_BOM_KEY=bom-secret-1\nlower_case_posix=lower-secret-2\n'
    const globalImp = await transport!.call<{
      importedCount: number
      names: string[]
      errors: string[]
    }>('vault.env.bulkImport', {
      raw: rawGlobal,
      scope: 'global',
      overwrite: true
    })
    expect(globalImp.importedCount).toBe(2)
    expect(globalImp.names).toContain('GLOBAL_BOM_KEY')
    expect(globalImp.names).toContain('lower_case_posix')
    expect(globalImp.errors).toEqual([])

    const projImp = await transport!.call<{ importedCount: number; names: string[] }>(
      'vault.env.bulkImport',
      {
        raw: 'PROJECT_SECRET_A=proj-val-a\n',
        scope: 'project',
        projectId: demoProjectId,
        overwrite: true
      }
    )
    expect(projImp.importedCount).toBe(1)

    const folderImp = await transport!.call<{ importedCount: number; names: string[] }>(
      'vault.env.bulkImport',
      {
        raw: 'FOLDER_SECRET_B=folder-val-b\n',
        scope: 'folder',
        projectId: demoProjectId,
        folderScope: 'services/api',
        overwrite: true
      }
    )
    expect(folderImp.importedCount).toBe(1)

    // Verify secrets exist via vault.secret.list and NEVER leak plaintext
    const listedSecrets = await transport!.call<Array<Record<string, unknown>>>('vault.secret.list', {
      projectId: demoProjectId
    })
    const names = listedSecrets.map((s) => String(s.name))
    expect(names).toContain('GLOBAL_BOM_KEY')
    expect(names).toContain('lower_case_posix')
    expect(names).toContain('PROJECT_SECRET_A')
    expect(names).toContain('FOLDER_SECRET_B')
    const serialized = JSON.stringify(listedSecrets)
    expect(serialized).not.toContain('bom-secret-1')
    expect(serialized).not.toContain('lower-secret-2')
    expect(serialized).not.toContain('proj-val-a')
    expect(serialized).not.toContain('folder-val-b')

    // Shield mode: disabled -> soft-scrub with syncHooks: true -> hooksInstalled: true
    const claudeHooksPath = path.join(homeDir, '.claude', 'settings.json')
    const disabledRes = await transport!.call<Record<string, unknown>>('policy.shield.setMode', {
      mode: 'disabled',
      syncHooks: true,
      hooksTargetPath: claudeHooksPath
    })
    expect(disabledRes.mode).toBe('disabled')

    const softScrubRes = await transport!.call<Record<string, unknown>>('policy.shield.setMode', {
      mode: 'soft-scrub',
      syncHooks: true,
      hooksTargetPath: claudeHooksPath
    })
    expect(softScrubRes.mode).toBe('soft-scrub')
    expect(softScrubRes.hooksInstalled).toBe(true)

    // Cursor hooksTargetPath WITHOUT agentId MUST write Cursor schema (not Claude PreToolUse!)
    const cursorHooksPath = path.join(homeDir, '.cursor', 'hooks.json')
    const cursorRes = await transport!.call<Record<string, unknown>>('policy.shield.setMode', {
      mode: 'soft-scrub',
      syncHooks: true,
      hooksTargetPath: cursorHooksPath
    })
    expect(cursorRes.hooksInstalled).toBe(true)
    expect(fs.existsSync(cursorHooksPath)).toBe(true)
    const cursorJson = JSON.parse(fs.readFileSync(cursorHooksPath, 'utf8')) as Record<string, unknown>
    expect(cursorJson.version).toBe(1)
    const cursorHooks = (cursorJson.hooks ?? {}) as Record<string, unknown>
    expect(cursorHooks).not.toHaveProperty('PreToolUse')
    expect(
      Object.keys(cursorHooks).some(
        (k) => k === 'beforeShellExecution' || k === 'beforeReadFile' || k === 'beforeMCPExecution'
      )
    ).toBe(true)

    // vault.sandbox.status returns real homePathOptions array
    const sandboxStatus = await transport!.call<Record<string, unknown>>('vault.sandbox.status', {})
    expect(Array.isArray(sandboxStatus.homePathOptions)).toBe(true)
    expect((sandboxStatus.homePathOptions as unknown[]).length).toBeGreaterThan(0)

    // policy.shield.updateConfig persists and reads back via getConfig & window.api.cliVault.getShieldStatus
    const updatedCfg = await transport!.call<Record<string, unknown>>('policy.shield.updateConfig', {
      enabled: true,
      softScrubEnabled: true,
      isolatePid: false,
      disabledHomeSubpaths: ['.ssh']
    })
    expect(updatedCfg.isolatePid).toBe(false)
    expect(updatedCfg.disabledHomeSubpaths).toContain('.ssh')

    const readBackCfg = await transport!.call<Record<string, unknown>>('policy.shield.getConfig', {})
    expect(readBackCfg.isolatePid).toBe(false)
    expect(readBackCfg.disabledHomeSubpaths).toContain('.ssh')

    const uiShield = await api.cliVault.getShieldStatus()
    expect(Array.isArray(uiShield.homePathOptions)).toBe(true)
    expect(uiShield.homePathOptions.length).toBeGreaterThan(0)
  })

  it('[claim:global-rules-home-conflict] globalRules.link writes $HOME/.claude/CLAUDE.md, detects external edit as conflict, refuses overwrite onConflict: refuse, and unlinks cleanly', async () => {
    const claudeMdPath = path.join(homeDir, '.claude', 'CLAUDE.md')
    const canonicalText = '# Harpia Canonical Rules\nAlways test real boundaries.\n'

    // Save canonical rules first
    const savedRes = await client.call<Record<string, unknown>>('globalRules.save', {
      content: canonicalText
    })
    expectOk(savedRes, 'globalRules.save')

    // Link claude target
    const linkRes = await client.call<{ state: { targets: Array<Record<string, unknown>> } }>(
      'globalRules.link',
      { targetId: 'claude', onConflict: 'backup-and-replace' }
    )
    const linked = expectOk(linkRes, 'globalRules.link')
    expect(fs.existsSync(claudeMdPath)).toBe(true)

    // Verify status is 'linked' via globalRules.read (and Rust rules.status)
    const readRes = await client.call<{ targets: Array<Record<string, unknown>> }>(
      'globalRules.read',
      {}
    )
    const readState = expectOk(readRes, 'globalRules.read')
    const claudeTarget1 = readState.targets.find((t) => String(t.id) === 'claude')
    expect(claudeTarget1).toBeDefined()
    expect(claudeTarget1!.status).toBe('linked')

    // Mutate $HOME/.claude/CLAUDE.md externally (replace symlink or file with independent edited file)
    const externalContent = '# External Human Edit\nDo not clobber me!\n'
    fs.rmSync(claudeMdPath, { force: true })
    fs.writeFileSync(claudeMdPath, externalContent, 'utf8')

    // Now globalRules.read MUST report 'conflict'
    const readConflictRes = await client.call<{ targets: Array<Record<string, unknown>> }>(
      'globalRules.read',
      {}
    )
    const conflictState = expectOk(readConflictRes, 'globalRules.read after mutation')
    const claudeTarget2 = conflictState.targets.find((t) => String(t.id) === 'claude')
    expect(claudeTarget2!.status).toBe('conflict')

    // globalRules.link with onConflict: 'refuse' MUST refuse overwrite without touching $HOME file!
    const refusedRes = await client.call<{ conflict?: boolean; outcome?: string }>(
      'globalRules.link',
      { targetId: 'claude', onConflict: 'refuse' }
    )
    const refused = expectOk(refusedRes, 'globalRules.link refuse')
    expect(refused.conflict).toBe(true)
    expect(fs.readFileSync(claudeMdPath, 'utf8')).toBe(externalContent)

    // Re-link cleanly with backup-and-replace (creates backup), then unlink restores external file;
    // then remove external file, link freshly without backup, and verify unlink removes link cleanly!
    const relinkRes = await client.call('globalRules.link', {
      targetId: 'claude',
      onConflict: 'backup-and-replace'
    })
    expectOk(relinkRes, 'globalRules.link backup-and-replace')

    const unlinkRestoreRes = await client.call<{ state: { targets: Array<Record<string, unknown>> } }>(
      'globalRules.unlink',
      { targetId: 'claude' }
    )
    expectOk(unlinkRestoreRes, 'globalRules.unlink restore backup')
    expect(fs.readFileSync(claudeMdPath, 'utf8')).toBe(externalContent)

    // Remove the restored unmanaged file, link freshly, and verify unlink deletes the symlink cleanly
    fs.rmSync(claudeMdPath, { force: true })
    expectOk(
      await client.call('globalRules.link', { targetId: 'claude', onConflict: 'refuse' }),
      'globalRules.link fresh'
    )
    expect(fs.existsSync(claudeMdPath)).toBe(true)

    const unlinkCleanRes = await client.call<{ state: { targets: Array<Record<string, unknown>> } }>(
      'globalRules.unlink',
      { targetId: 'claude' }
    )
    const unlinked = expectOk(unlinkCleanRes, 'globalRules.unlink clean')
    const claudeTarget3 = unlinked.state.targets.find((t) => String(t.id) === 'claude')
    expect(claudeTarget3!.status).not.toBe('linked')
    expect(fs.existsSync(claudeMdPath)).toBe(false)
    expect(linked.state.targets.length).toBeGreaterThan(0)
  })

  it('[claim:ai-memory-dryrun-and-archive] AI memory project-filtered okf-archive .tar.gz export, dryRun import preview without DB insert, real import, and config persistence', async () => {
    // Write 2 pages across 2 projects
    const p1 = await transport!.call<Record<string, unknown>>('memory.write', {
      projectId: 'proj-alpha',
      slug: 'alpha-notes',
      title: 'Alpha Architecture',
      contentMd: 'Alpha body content 123',
      tags: ['alpha']
    })
    expect(p1).toBeTruthy()

    const p2 = await transport!.call<Record<string, unknown>>('memory.write', {
      projectId: 'proj-beta',
      slug: 'beta-notes',
      title: 'Beta Architecture',
      contentMd: 'Beta body content 456',
      tags: ['beta']
    })
    expect(p2).toBeTruthy()

    // Export ONLY proj-alpha as okf-archive to <tmp>/mem.tar.gz
    const archivePath = path.join(tmpRoot, 'mem.tar.gz')
    const expRes = await client.call<{
      ok: boolean
      outputPath: string
      exportedCount: number
    }>('aiMemory.exportPages', {
      project: 'proj-alpha',
      format: 'okf-archive',
      destinationPath: archivePath
    })
    const exported = expectOk(expRes, 'aiMemory.exportPages')
    expect(exported.ok).toBe(true)
    expect(exported.exportedCount).toBe(1)

    // Verify archivePath is a REAL .tar.gz FILE (NOT a directory!)
    expect(fs.existsSync(archivePath)).toBe(true)
    const stat = fs.statSync(archivePath)
    expect(stat.isFile()).toBe(true)
    expect(stat.isDirectory()).toBe(false)
    // Verify gzip magic header (0x1f 0x8b)
    const header = fs.readFileSync(archivePath).subarray(0, 2)
    expect(header[0]).toBe(0x1f)
    expect(header[1]).toBe(0x8b)

    // Delete both pages from SQLite
    expectOk(
      await client.call('aiMemory.deletePage', { projectId: 'proj-alpha', slug: 'alpha-notes' }),
      'delete alpha'
    )
    expectOk(
      await client.call('aiMemory.deletePage', { projectId: 'proj-beta', slug: 'beta-notes' }),
      'delete beta'
    )
    const afterDel = await transport!.call<Array<Record<string, unknown>>>('memory.list', {})
    expect(afterDel.length).toBe(0)

    // Dry-run import MUST return preview counts WITHOUT inserting rows into SQLite!
    const dryRes = await client.call<{
      ok: boolean
      dryRun: boolean
      wouldImport: number
      importedCount: number
    }>('aiMemory.importPages', {
      sourcePath: archivePath,
      project: 'proj-alpha',
      dryRun: true
    })
    const dry = expectOk(dryRes, 'aiMemory.importPages dryRun')
    expect(dry.dryRun).toBe(true)
    expect(dry.wouldImport).toBe(1)

    const afterDryRun = await transport!.call<Array<Record<string, unknown>>>('memory.list', {})
    expect(afterDryRun.length).toBe(0)

    // Real import MUST insert ONLY proj-alpha's page
    const realImpRes = await client.call<{ ok: boolean; importedCount: number }>(
      'aiMemory.importPages',
      {
        sourcePath: archivePath,
        project: 'proj-alpha',
        dryRun: false
      }
    )
    const realImp = expectOk(realImpRes, 'aiMemory.importPages real')
    expect(realImp.importedCount).toBe(1)

    const afterRealImp = await transport!.call<Array<Record<string, unknown>>>('memory.list', {})
    expect(afterRealImp.length).toBe(1)
    expect(String(afterRealImp[0].slug)).toBe('alpha-notes')
    expect(String(afterRealImp[0].projectId)).toBe('proj-alpha')

    // aiMemory.updateConfig + getConfig persists!
    const updCfgRes = await client.call<Record<string, unknown>>('aiMemory.updateConfig', {
      enabled: true,
      autoCapture: false,
      retentionDays: 45
    })
    expectOk(updCfgRes, 'aiMemory.updateConfig')

    const gotCfgRes = await client.call<Record<string, unknown>>('aiMemory.getConfig', {})
    const gotCfg = expectOk(gotCfgRes, 'aiMemory.getConfig')
    expect(gotCfg.autoCapture).toBe(false)
    expect(gotCfg.retentionDays).toBe(45)
  })

  it('[claim:builtin-skills-real-and-delete] skills.installBuiltin writes substantive SKILL.md (>100 bytes), previewDelete & delete remove from disk', async () => {
    const installed = await transport!.call<Record<string, unknown>>('skills.installBuiltin', {
      name: 'harpia-ui-studio'
    })
    expect(installed).toBeTruthy()

    const skillPath = String(
      installed.skillMdPath ?? installed.path ?? installed.filePath ?? ''
    )
    expect(skillPath.length).toBeGreaterThan(0)
    const mdFile = skillPath.endsWith('SKILL.md') ? skillPath : path.join(skillPath, 'SKILL.md')
    expect(fs.existsSync(mdFile)).toBe(true)
    const content = fs.readFileSync(mdFile, 'utf8')
    expect(content.length).toBeGreaterThan(100)
    expect(content.trim()).not.toBe('# harpia-ui-studio')

    const skillIdOrName = String(installed.id ?? installed.name ?? 'harpia-ui-studio')
    const previewRes = await client.call<{
      operationId: string
      skills: Array<{ id: string; name: string; placements: unknown[]; blocked?: string }>
    }>('skills.previewDelete', {
      skills: [{ id: skillIdOrName, name: 'harpia-ui-studio', directoryPath: path.dirname(mdFile) }]
    })
    const preview = expectOk(previewRes, 'skills.previewDelete')
    expect(preview.skills.length).toBeGreaterThan(0)
    expect(preview.skills[0]?.placements.length ?? 0).toBeGreaterThan(0)

    const deletedRes = await client.call<{
      operationId: string
      skills: Array<{ id: string; name: string; status: string }>
    }>('skills.delete', {
      skills: [{ id: skillIdOrName, name: 'harpia-ui-studio', directoryPath: path.dirname(mdFile) }]
    })
    const deleted = expectOk(deletedRes, 'skills.delete')
    expect(deleted.skills[0]?.status).toBe('deleted')
    expect(fs.existsSync(mdFile)).toBe(false)
  })

  it('[claim:wakatime-apikey-and-relay] wakatime.setApiKey -> status apiKeySource === orca -> setRelayConfig persists -> clearApiKey clears', async () => {
    const setRes = await client.call<Record<string, unknown>>('wakatime.setApiKey', {
      apiKey: 'waka_roundtrip_test_key_12345'
    })
    expectOk(setRes, 'wakatime.setApiKey')

    const status1 = expectOk(
      await client.call<Record<string, unknown>>('wakatime.status', {}),
      'wakatime.status after setApiKey'
    )
    expect(status1.apiKeySource).toBe('orca')

    const relayRes = expectOk(
      await client.call<Record<string, unknown>>('wakatime.setRelayConfig', {
        config: {
          enabled: true,
          intervalSeconds: 90,
          organicRotation: false,
          selectedProjects: ['demo-repo'],
          primaryProjectWeights: { 'demo-repo': 5 }
        }
      }),
      'wakatime.setRelayConfig'
    )
    expect(relayRes).toBeTruthy()

    const status2 = expectOk(
      await client.call<Record<string, unknown>>('wakatime.status', {}),
      'wakatime.status after setRelayConfig'
    )
    const relayCfg = (status2.relay ?? {}) as Record<string, unknown>
    expect(relayCfg.enabled).toBe(true)
    expect(relayCfg.intervalSeconds).toBe(90)
    expect(relayCfg.organicRotation).toBe(false)
    expect(relayCfg.selectedProjects).toEqual(['demo-repo'])

    const clearRes = expectOk(
      await client.call<Record<string, unknown>>('wakatime.clearApiKey', {}),
      'wakatime.clearApiKey'
    )
    expect(clearRes.apiKeySource).not.toBe('orca')
  })

  it('[claim:multi-repo-and-workspace-space] scanNestedRepos, createMultiRepo, add/preview/remove repo worktree, workspaceSpace.analyze, artifacts CRUD, usage & layout.subscribe', async () => {
    // 1. git.scanNestedRepos discovers repo-a and repo-b
    const scanRes = await transport!.call<{
      repos?: Array<{ name?: string; path?: string; relativePath?: string }>
    }>('git.scanNestedRepos', { path: multiRootDir })
    const scannedRepos = Array.isArray(scanRes) ? scanRes : (scanRes?.repos ?? [])
    const scannedPaths = scannedRepos.map((r: Record<string, unknown>) =>
      String(r.relativePath ?? r.name ?? r.path ?? '')
    )
    expect(scannedPaths.some((s) => s.includes('repo-a'))).toBe(true)
    expect(scannedPaths.some((s) => s.includes('repo-b'))).toBe(true)

    // 2. Register repo-a and repo-b as projects & create multi-repo workspace
    const projA = await transport!.call<{ id: string }>('project.add', {
      rootPath: repoADir,
      name: 'repo-a',
      icon: null,
      groupName: null
    })
    const projB = await transport!.call<{ id: string }>('project.add', {
      rootPath: repoBDir,
      name: 'repo-b',
      icon: null,
      groupName: null
    })

    const multiWs = await transport!.call<{
      anchorWorkspace: { id: string; path: string }
      companionWorkspaces: Array<{ id: string; path: string }>
    }>('workspace.createMultiRepo', {
      anchorProjectId: projA.id,
      name: 'multi-roundtrip-ws',
      branch: 'feat/multi-rt',
      baseRef: 'main',
      memberProjectIds: []
    })
    expect(multiWs.anchorWorkspace?.id).toBeTruthy()
    const multiParentDir = path.dirname(multiWs.anchorWorkspace.path)

    // addRepoWorktree (repo-b) -> previewNestedRemoval -> removeRepoWorktree
    const addedMember = await transport!.call<{
      checkoutPath?: string
      path?: string
      worktreePath?: string
    }>('workspace.addRepoWorktree', {
      parentDir: multiParentDir,
      repoPath: repoBDir,
      branch: 'feat/multi-rt-b',
      baseRef: 'main'
    })
    const memberCheckoutPath = String(
      addedMember.checkoutPath ?? addedMember.worktreePath ?? addedMember.path ?? ''
    )
    expect(memberCheckoutPath.length).toBeGreaterThan(0)

    const previewRem = await transport!.call<Record<string, unknown>>(
      'workspace.previewNestedRemoval',
      {
        worktreePath: memberCheckoutPath
      }
    )
    expect(previewRem).toBeTruthy()

    const removedMember = await transport!.call<Record<string, unknown>>(
      'workspace.removeRepoWorktree',
      {
        repoPath: repoBDir,
        checkoutPath: memberCheckoutPath,
        force: true
      }
    )
    expect(removedMember).toBeTruthy()

    // 3. window.api.workspaceSpace.analyze returns valid analysis (zero TypeError!)
    const spaceRes = await api.workspaceSpace.analyze()
    expect(spaceRes.ok, JSON.stringify(spaceRes)).toBe(true)
    if (spaceRes.ok) {
      expect(typeof spaceRes.analysis.totalSizeBytes).toBe('number')
      expect(Array.isArray(spaceRes.analysis.repos)).toBe(true)
      expect(Array.isArray(spaceRes.analysis.worktrees)).toBe(true)
      expect(spaceRes.analysis.worktreeCount).toBeGreaterThanOrEqual(1)
    }

    // 4. artifact.create / list / delete
    const createdArt = await transport!.call<{ id: string; title: string }>('artifact.create', {
      workspaceId: demoWorkspaceId,
      kind: 'markdown',
      title: 'Roundtrip Spec Artifact',
      content: '# Roundtrip\nReal CAS content.'
    })
    expect(createdArt.id).toBeTruthy()

    const artList = await transport!.call<Array<{ id: string }>>('artifact.list', {
      workspaceId: demoWorkspaceId
    })
    expect(artList.some((a) => a.id === createdArt.id)).toBe(true)

    const artDel = await transport!.call<boolean>('artifact.delete', { id: createdArt.id })
    expect(artDel).toBe(true)

    // 5. usage.call (claudeUsage, codexUsage) returns valid shapes
    const claudeUsage = expectOk(
      await client.call<Record<string, unknown>>('usage.call', {
        method: 'claudeUsage:getSnapshot',
        params: { range: '7d' }
      }),
      'usage.call claudeUsage'
    )
    expect(claudeUsage).toHaveProperty('summary')

    const codexUsage = expectOk(
      await client.call<Record<string, unknown>>('usage.call', {
        method: 'codexUsage:getSnapshot',
        params: { range: '7d' }
      }),
      'usage.call codexUsage'
    )
    expect(codexUsage).toHaveProperty('summary')

    // 6. layout.subscribe emits immediate snapshot!
    const frames: unknown[] = []
    const sub = await client.subscribe(
      'layout.subscribe',
      {},
      {
        onResponse: (resp) => {
          if (resp.ok) frames.push(resp.result)
        }
      }
    )
    expect(frames.length).toBeGreaterThanOrEqual(1)
    sub.unsubscribe()
  })

  it('[claim:accounts-and-ratelimits-roundtrip] accounts.list & subscribe snapshot, bridge add/rename/select/remove, provider credentials save/status/clear', async () => {
    // 1. accounts.list returns real snapshot with claude, codex, antigravity, rateLimits
    const listSnap = expectOk(
      await client.call<Record<string, unknown>>('accounts.list', {}),
      'accounts.list'
    )
    expect(listSnap).toHaveProperty('claude')
    expect(listSnap).toHaveProperty('codex')
    expect(listSnap).toHaveProperty('antigravity')
    expect(listSnap).toHaveProperty('rateLimits')

    // 2. accounts.subscribe emits real snapshot
    const subSnapshots: Array<Record<string, unknown>> = []
    const sub = await client.subscribe(
      'accounts.subscribe',
      {},
      {
        onResponse: (resp) => {
          if (resp.ok && resp.result && typeof resp.result === 'object') {
            subSnapshots.push(resp.result as Record<string, unknown>)
          }
        }
      }
    )
    await new Promise((r) => setTimeout(r, 150))
    expect(subSnapshots.length).toBeGreaterThanOrEqual(1)
    const rawFrame = subSnapshots[0]
    const snap = (
      rawFrame.snapshot && typeof rawFrame.snapshot === 'object' ? rawFrame.snapshot : rawFrame
    ) as Record<string, unknown>
    expect(snap).toHaveProperty('claude')
    expect(snap).toHaveProperty('codex')
    expect(snap).toHaveProperty('antigravity')
    expect(snap).toHaveProperty('rateLimits')
    sub.unsubscribe()

    // 3. accounts.bridge.add -> rename -> select -> remove
    const addedAcc = await transport!.call<Record<string, unknown>>('accounts.bridge.add', {
      provider: 'claude',
      label: 'Roundtrip Claude Account',
      spawnCli: false
    })
    const accountId = String(addedAcc.accountId ?? addedAcc.id ?? '')
    expect(accountId.length).toBeGreaterThan(0)

    const renamedAcc = await transport!.call<Record<string, unknown>>('accounts.bridge.rename', {
      provider: 'claude',
      accountId,
      displayName: 'Renamed Claude Account'
    })
    expect(renamedAcc).toBeTruthy()

    const selectedAcc = await transport!.call<Record<string, unknown>>('accounts.bridge.select', {
      provider: 'claude',
      accountId
    })
    expect(selectedAcc).toBeTruthy()

    const removedAcc = await transport!.call<Record<string, unknown>>('accounts.bridge.remove', {
      provider: 'claude',
      accountId
    })
    expect(removedAcc).toBeTruthy()

    // 4. saveProviderCredential -> providerStatus -> clearProviderCredential
    const savedCred = await transport!.call<Record<string, unknown>>(
      'accounts.bridge.saveProviderCredential',
      {
        provider: 'deepseek',
        apiKey: 'sk-deepseek-roundtrip-secret-123'
      }
    )
    expect(savedCred).toBeTruthy()

    const statusCred = await transport!.call<Record<string, unknown>>(
      'accounts.bridge.providerStatus',
      { provider: 'deepseek' }
    )
    expect(statusCred.apiKeyConfigured).toBe(true)
    expect(statusCred.apiKeyProtection).toBe('sealed')

    const clearedCred = await transport!.call<Record<string, unknown>>(
      'accounts.bridge.clearProviderCredential',
      { provider: 'deepseek' }
    )
    expect(clearedCred).toBeTruthy()

    const statusAfterClear = await transport!.call<Record<string, unknown>>(
      'accounts.bridge.providerStatus',
      { provider: 'deepseek' }
    )
    expect(statusAfterClear.apiKeyConfigured).toBe(false)
  })

  it('[claim:chat-advanced-and-attachments] attachment uploadStart/Append/Commit/read/readTextChunk byte round-trip + chat rename/compact/outline/discoverModels/close/delete', async () => {
    // Create a real chat session first
    const createdChat = await transport!.call<{ id: string }>('chat.create', {
      workspaceId: demoWorkspaceId,
      agentId: 'claude',
      title: 'Initial Chat Title'
    })
    const sessionId = createdChat.id
    expect(sessionId).toBeTruthy()

    // Send a message so outline/compact have real content
    await transport!.call('chat.send', {
      sessionId,
      role: 'user',
      content: 'First user prompt for outline'
    })

    // 1. agentSessionAttachment uploadStart -> uploadAppend -> uploadCommit -> read -> readTextChunk
    const payloadText = 'Line 1: hello real bytes\nLine 2: second chunk payload\n'
    const part1 = Buffer.from(payloadText.slice(0, 20), 'utf8').toString('base64')
    const part2 = Buffer.from(payloadText.slice(20), 'utf8').toString('base64')

    const startRes = expectOk(
      await client.call<Record<string, unknown>>('agentSessionAttachment.uploadStart', {
        sessionId,
        name: 'notes.txt',
        mimeType: 'text/plain',
        byteLength: Buffer.byteLength(payloadText, 'utf8')
      }),
      'agentSessionAttachment.uploadStart'
    )
    const uploadId = String(startRes.uploadId ?? startRes.id ?? '')
    expect(uploadId.length).toBeGreaterThan(0)

    expectOk(
      await client.call('agentSessionAttachment.uploadAppend', {
        uploadId,
        contentBase64: part1,
        offset: 0
      }),
      'agentSessionAttachment.uploadAppend 1'
    )
    expectOk(
      await client.call('agentSessionAttachment.uploadAppend', {
        uploadId,
        contentBase64: part2,
        offset: 20
      }),
      'agentSessionAttachment.uploadAppend 2'
    )

    const commitRes = expectOk(
      await client.call<Record<string, unknown>>('agentSessionAttachment.uploadCommit', {
        uploadId
      }),
      'agentSessionAttachment.uploadCommit'
    )
    const attachmentId = String(
      commitRes.attachmentId ??
        commitRes.id ??
        (commitRes.attachment as Record<string, unknown> | undefined)?.id ??
        ''
    )
    const attachmentPath = String(
      commitRes.path ??
        (commitRes.attachment as Record<string, unknown> | undefined)?.path ??
        ''
    )
    expect(attachmentId.length > 0 || attachmentPath.length > 0).toBe(true)

    const readRes = expectOk(
      await client.call<Record<string, unknown>>('agentSessionAttachment.read', {
        attachmentId,
        path: attachmentPath
      }),
      'agentSessionAttachment.read'
    )
    const readBytes =
      typeof readRes.contentBase64 === 'string'
        ? Buffer.from(readRes.contentBase64, 'base64').toString('utf8')
        : typeof readRes.dataBase64 === 'string'
          ? Buffer.from(readRes.dataBase64, 'base64').toString('utf8')
          : String(readRes.text ?? readRes.content ?? '')
    expect(readBytes).toBe(payloadText)

    const chunkRes = expectOk(
      await client.call<Record<string, unknown>>('agentSessionAttachment.readTextChunk', {
        attachmentId,
        path: attachmentPath,
        offset: 0,
        limit: 16
      }),
      'agentSessionAttachment.readTextChunk'
    )
    const chunkText = String(chunkRes.text ?? chunkRes.content ?? chunkRes.chunk ?? '')
    expect(payloadText.startsWith(chunkText)).toBe(true)
    expect(chunkText.length).toBeGreaterThan(0)

    // 2. chat.rename -> chat.compact -> chat.conversationOutline -> chat.discoverModels -> chat.close -> chat.delete
    const renamed = await transport!.call<Record<string, unknown>>('chat.rename', {
      sessionId,
      title: 'Renamed Chat Session'
    })
    expect(renamed).toBeTruthy()

    const compacted = await transport!.call<Record<string, unknown>>('chat.compact', {
      sessionId
    })
    expect(compacted).toBeTruthy()

    const outline = await transport!.call<Record<string, unknown>>('chat.conversationOutline', {
      sessionId
    })
    expect(outline).toBeTruthy()

    const models = await transport!.call<Record<string, unknown>>('chat.discoverModels', {
      agentId: 'claude'
    })
    expect(models).toBeTruthy()

    const closed = await transport!.call<Record<string, unknown>>('chat.close', { sessionId })
    expect(closed).toBeTruthy()

    const deleted = await transport!.call<Record<string, unknown>>('chat.delete', { sessionId })
    expect(deleted).toBeTruthy()
  })

  it('[claim:git-advanced-real-repo] real merge conflict lifecycle (conflictOperation -> resolveConflict -> completeMerge), cherryPick, revert, branchDiff, commitDiff, atRiskLocalFiles, commit/PR generators', async () => {
    // 1. localBranches & conflictOperation when clean
    const branchesRes = await transport!.call<unknown>('git.localBranches', {
      workspaceId: demoWorkspaceId
    })
    const branchesArr = Array.isArray(branchesRes)
      ? branchesRes
      : ((branchesRes as Record<string, unknown>)?.branches as unknown[] ?? [])
    expect(branchesArr.length).toBeGreaterThanOrEqual(1)

    const cleanOp = expectOk(
      await client.call<string>('git.conflictOperation', {
        workspaceId: demoWorkspaceId
      }),
      'git.conflictOperation clean'
    )
    expect(['unknown', 'none']).toContain(cleanOp)

    // 2. Trigger a REAL merge conflict in demoRepoDir
    execFileSync('git', ['checkout', '-b', 'branch-theirs'], { cwd: demoRepoDir, stdio: 'ignore' })
    fs.writeFileSync(path.join(demoRepoDir, 'conflict.txt'), 'theirs version\n', 'utf8')
    execFileSync('git', ['add', 'conflict.txt'], { cwd: demoRepoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'theirs change'], { cwd: demoRepoDir, stdio: 'ignore' })

    execFileSync('git', ['checkout', 'main'], { cwd: demoRepoDir, stdio: 'ignore' })
    fs.writeFileSync(path.join(demoRepoDir, 'conflict.txt'), 'ours version\n', 'utf8')
    execFileSync('git', ['add', 'conflict.txt'], { cwd: demoRepoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'ours change'], { cwd: demoRepoDir, stdio: 'ignore' })

    // Run git merge branch-theirs (expect non-zero exit due to conflict)
    let mergeConflicted = false
    try {
      execFileSync('git', ['merge', 'branch-theirs'], { cwd: demoRepoDir, stdio: 'ignore' })
    } catch {
      mergeConflicted = true
    }
    expect(mergeConflicted).toBe(true)

    // git.conflictOperation MUST now return 'merge'!
    const mergeOp = expectOk(
      await client.call<string>('git.conflictOperation', {
        workspaceId: demoWorkspaceId
      }),
      'git.conflictOperation during merge'
    )
    expect(mergeOp).toBe('merge')

    // git.resolveConflict ('theirs') -> git.completeMerge
    expectOk(
      await client.call('git.resolveConflict', {
        workspaceId: demoWorkspaceId,
        filePath: 'conflict.txt',
        resolution: 'theirs'
      }),
      'git.resolveConflict'
    )
    expect(fs.readFileSync(path.join(demoRepoDir, 'conflict.txt'), 'utf8')).toContain(
      'theirs version'
    )

    expectOk(
      await client.call('git.completeMerge', {
        workspaceId: demoWorkspaceId,
        message: 'Merge branch-theirs resolved via roundtrip'
      }),
      'git.completeMerge'
    )

    // 3. Create a feature branch commit for cherryPick, revert, branchDiff, commitDiff
    execFileSync('git', ['checkout', '-b', 'feat-cherry'], { cwd: demoRepoDir, stdio: 'ignore' })
    fs.writeFileSync(path.join(demoRepoDir, 'cherry.txt'), 'cherry picked content\n', 'utf8')
    execFileSync('git', ['add', 'cherry.txt'], { cwd: demoRepoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'feat: add cherry file'], {
      cwd: demoRepoDir,
      stdio: 'ignore'
    })
    const cherrySha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: demoRepoDir,
      encoding: 'utf8'
    }).trim()
    execFileSync('git', ['checkout', 'main'], { cwd: demoRepoDir, stdio: 'ignore' })

    // branchDiff
    const branchDiff = expectOk(
      await client.call<Record<string, unknown>>('git.branchDiff', {
        workspaceId: demoWorkspaceId,
        baseBranch: 'main',
        targetBranch: 'feat-cherry'
      }),
      'git.branchDiff'
    )
    expect(branchDiff).toBeTruthy()

    // commitDiff
    const commitDiff = expectOk(
      await client.call<Record<string, unknown>>('git.commitDiff', {
        workspaceId: demoWorkspaceId,
        sha: cherrySha
      }),
      'git.commitDiff'
    )
    expect(commitDiff).toBeTruthy()

    // cherryPick
    expectOk(
      await client.call('git.cherryPick', {
        workspaceId: demoWorkspaceId,
        sha: cherrySha
      }),
      'git.cherryPick'
    )
    expect(fs.existsSync(path.join(demoRepoDir, 'cherry.txt'))).toBe(true)

    // revert HEAD (the cherry-picked commit)
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: demoRepoDir,
      encoding: 'utf8'
    }).trim()
    expectOk(
      await client.call('git.revert', {
        workspaceId: demoWorkspaceId,
        sha: headSha
      }),
      'git.revert'
    )
    expect(fs.existsSync(path.join(demoRepoDir, 'cherry.txt'))).toBe(false)

    // atRiskLocalFiles (add an untracked file to inspect)
    fs.writeFileSync(path.join(demoRepoDir, 'untracked-risk.txt'), 'unsaved local file\n', 'utf8')
    const atRisk = expectOk(
      await client.call<Record<string, unknown>>('git.atRiskLocalFiles', {
        workspaceId: demoWorkspaceId
      }),
      'git.atRiskLocalFiles'
    )
    expect(atRisk).toBeTruthy()

    // generateCommitMessage (stage a real change first so stagedOnly analyzer has real diff!) & generatePullRequestFields
    execFileSync('git', ['add', 'untracked-risk.txt'], { cwd: demoRepoDir, stdio: 'ignore' })
    const commitMsg = expectOk(
      await client.call<Record<string, unknown>>('git.generateCommitMessage', {
        workspaceId: demoWorkspaceId,
        stagedOnly: true
      }),
      'git.generateCommitMessage'
    )
    expect(commitMsg.success).toBe(true)
    expect(typeof commitMsg.message).toBe('string')
    expect(String(commitMsg.message).length).toBeGreaterThan(0)

    const prFields = expectOk(
      await client.call<Record<string, unknown>>('git.generatePullRequestFields', {
        workspaceId: demoWorkspaceId,
        baseBranch: 'main'
      }),
      'git.generatePullRequestFields'
    )
    expect(prFields).toBeTruthy()
    expect(typeof (prFields.title ?? prFields.error)).toBe('string')
  })

  it('[claim:terminal-ports-files-clipboard] clipboard PNG temp file + commitImageUpload, files.formatText, terminal artifacts, workspacePorts.probePage loopback 200 & SSRF block', async () => {
    // 1. clipboard.saveImageAsTempFile (real PNG bytes -> real file on disk) -> commitImageUpload
    const savedImg = await api.clipboard.saveImageAsTempFile({
      contentBase64: SAMPLE_PNG_BASE64,
      mimeType: 'image/png'
    })
    expect(savedImg).toBeTruthy()
    const imgPath = String(savedImg.path ?? savedImg.filePath ?? '')
    expect(imgPath.length).toBeGreaterThan(0)
    expect(fs.existsSync(imgPath)).toBe(true)
    const imgBytes = fs.readFileSync(imgPath)
    // PNG magic signature
    expect(imgBytes[0]).toBe(0x89)
    expect(imgBytes[1]).toBe(0x50)
    expect(imgBytes[2]).toBe(0x4e)
    expect(imgBytes[3]).toBe(0x47)

    const committedImg = await client.call<Record<string, unknown>>('clipboard.commitImageUpload', {
      tempPath: imgPath,
      path: imgPath,
      workspaceId: demoWorkspaceId
    })
    expectOk(committedImg, 'clipboard.commitImageUpload')

    // 2. files.formatText formats JSON
    const formatted = expectOk(
      await client.call<Record<string, unknown>>('files.formatText', {
        content: '{"b":2,"a":1}',
        language: 'json',
        filePath: 'sample.json'
      }),
      'files.formatText'
    )
    const outText = String(formatted.content ?? formatted.text ?? '')
    expect(outText).toContain('\n')
    expect(JSON.parse(outText)).toEqual({ b: 2, a: 1 })

    // 3. files.writeTerminalArtifact / readTerminalArtifact
    const artContent = 'terminal output snapshot line 1\nline 2\n'
    const writtenArt = expectOk(
      await client.call<Record<string, unknown>>('files.writeTerminalArtifact', {
        workspaceId: demoWorkspaceId,
        content: artContent,
        name: 'roundtrip-term.log'
      }),
      'files.writeTerminalArtifact'
    )
    const artRef = String(writtenArt.path ?? writtenArt.id ?? writtenArt.artifactId ?? '')
    expect(artRef.length).toBeGreaterThan(0)

    const readArt = expectOk(
      await client.call<Record<string, unknown>>('files.readTerminalArtifact', {
        workspaceId: demoWorkspaceId,
        path: writtenArt.path,
        id: writtenArt.id,
        artifactId: writtenArt.artifactId
      }),
      'files.readTerminalArtifact'
    )
    expect(String(readArt.content ?? readArt.text ?? '')).toBe(artContent)

    // 4. workspacePorts.probePage probes real loopback HTTP server -> reachable: true, statusCode: 200
    const probeOk = expectOk(
      await client.call<Record<string, unknown>>('workspacePorts.probePage', {
        url: loopbackUrl,
        port: loopbackPort
      }),
      'workspacePorts.probePage loopback'
    )
    expect(probeOk.reachable).toBe(true)
    expect(probeOk.statusCode).toBe(200)

    // 5. workspacePorts.probePage MUST reject non-loopback SSRF!
    const probeSsrf = await transport!
      .call<Record<string, unknown>>('ports.probePage', {
        url: 'http://169.254.169.254/latest/meta-data/'
      })
      .then((res) => ({ rejected: false, res }))
      .catch((err) => ({ rejected: true, err: String(err) }))
    expect(
      probeSsrf.rejected ||
        (probeSsrf.res && probeSsrf.res.reachable === false),
      `SSRF target must be blocked: ${JSON.stringify(probeSsrf)}`
    ).toBe(true)
  })

  it('[claim:orchestration-dock-and-aivault] orchestration run/task -> workerDockRead/Subscribe/Acknowledge/Stop + aiVault session discovery, prompt, resume, handoff & delete from disk', async () => {
    // 1. orchestration.run.create + task.create -> workerDockRead & workerDockSubscribe
    const run = await transport!.call<{ id: string }>('orchestration.run.create', {
      workspaceId: demoWorkspaceId,
      objective: 'Verify worker dock end-to-end'
    })
    expect(run.id).toBeTruthy()

    const task = await transport!.call<{ id: string }>('orchestration.task.create', {
      runId: run.id,
      title: 'Worker Task Alpha',
      spec: 'Execute roundtrip worker check'
    })
    expect(task.id).toBeTruthy()

    const dispatched = await transport!.call<{ dispatchId?: string; id?: string }>(
      'orchestration.task.dispatch',
      {
        runId: run.id,
        taskId: task.id,
        workspaceId: demoWorkspaceId,
        assigneeHandle: 'worker-alpha'
      }
    )
    expect(dispatched.dispatchId ?? dispatched.id).toBeTruthy()

    const dockRead = expectOk(
      await client.call<Record<string, unknown>>('orchestration.workerDockRead', {
        workspaceId: demoWorkspaceId,
        runId: run.id
      }),
      'orchestration.workerDockRead'
    )
    const workers = (dockRead.workers ?? dockRead.items ?? []) as Array<Record<string, unknown>>
    expect(Array.isArray(workers)).toBe(true)
    expect(workers.length).toBeGreaterThanOrEqual(1)

    const dockFrames: unknown[] = []
    const dockSub = await client.subscribe(
      'orchestration.workerDockSubscribe',
      { workspaceId: demoWorkspaceId, runId: run.id },
      {
        onResponse: (resp) => {
          if (resp.ok) dockFrames.push(resp.result)
        }
      }
    )
    await new Promise((r) => setTimeout(r, 150))
    expect(dockFrames.length).toBeGreaterThanOrEqual(1)
    dockSub.unsubscribe()

    const workerId = String(workers[0].id ?? workers[0].workerId ?? task.id)
    expectOk(
      await client.call('orchestration.workerDockAcknowledge', {
        workerId,
        taskId: task.id,
        runId: run.id
      }),
      'orchestration.workerDockAcknowledge'
    )
    expectOk(
      await client.call('orchestration.workerDockStop', {
        workerId,
        taskId: task.id,
        runId: run.id
      }),
      'orchestration.workerDockStop'
    )

    // 2. Seed temp Claude .jsonl transcript under temp $HOME/.claude/projects/demo/s1.jsonl
    const transcriptDir = path.join(homeDir, '.claude', 'projects', 'demo')
    fs.mkdirSync(transcriptDir, { recursive: true })
    const transcriptPath = path.join(transcriptDir, 's1.jsonl')
    const jsonlLines = [
      JSON.stringify({
        type: 'user',
        sessionId: 's1',
        cwd: demoRepoDir,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'Fix the roundtrip vault serialization bug' }
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 's1',
        cwd: demoRepoDir,
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: 'Inspecting the serializer now.' }
      })
    ].join('\n')
    fs.writeFileSync(transcriptPath, `${jsonlLines}\n`, 'utf8')

    // aiVault.listSessions discovers it!
    const listed = await api.aiVault.listSessions({ forceRescan: true } as Parameters<
      PreloadApi['aiVault']['listSessions']
    >[0])
    const sessions = Array.isArray(listed)
      ? listed
      : ((listed as unknown as Record<string, unknown>)?.sessions as Array<Record<string, unknown>> ?? [])
    const discovered = sessions.find(
      (s) =>
        String(s.sessionId ?? s.id ?? '') === 's1' ||
        String(s.filePath ?? s.path ?? '').includes('s1.jsonl')
    )
    expect(discovered, `Expected s1.jsonl in ${JSON.stringify(sessions)}`).toBeDefined()

    const firstPrompt = await api.aiVault.getFirstUserPrompt({
      agent: 'claude',
      sessionId: 's1',
      filePath: transcriptPath
    } as Parameters<PreloadApi['aiVault']['getFirstUserPrompt']>[0])
    const promptStr =
      typeof firstPrompt === 'string'
        ? firstPrompt
        : String((firstPrompt as unknown as Record<string, unknown>)?.prompt ?? '')
    expect(promptStr).toContain('Fix the roundtrip vault serialization bug')

    const resumeRes = await api.aiVault.prepareSessionResume({
      agent: 'claude',
      sessionId: 's1',
      filePath: transcriptPath,
      cwd: demoRepoDir
    } as Parameters<PreloadApi['aiVault']['prepareSessionResume']>[0])
    expect(resumeRes).toBeTruthy()

    const handoffRes = await api.aiVault.prepareSessionHandoff({
      agent: 'claude',
      sessionId: 's1',
      filePath: transcriptPath,
      cwd: demoRepoDir
    } as Parameters<PreloadApi['aiVault']['prepareSessionHandoff']>[0])
    expect(handoffRes).toBeTruthy()

    // deleteSession MUST delete the file from disk!
    const delRes = await api.aiVault.deleteSession({
      agent: 'claude',
      sessionId: 's1',
      filePath: transcriptPath
    } as Parameters<PreloadApi['aiVault']['deleteSession']>[0])
    expect(delRes).toBeTruthy()
    expect(fs.existsSync(transcriptPath)).toBe(false)
  })

  it('[claim:plugins-diagnostics-crash-updater] crashReports record/getLatestPending/dismiss, diagnostics collectBundle/deleteBundle on disk, updater version & Linux instructions, plugin.consent & policy.approval.resolve', async () => {
    // 1. crashReports.recordRendererError -> getLatestPending -> dismiss
    const rec = await api.crashReports.recordRendererError({
      message: 'Roundtrip synthetic renderer crash',
      stack: 'Error: Roundtrip\n  at TestSuite (test.ts:1:1)',
      componentStack: 'at App'
    } as Parameters<PreloadApi['crashReports']['recordRendererError']>[0])
    expect(rec).toBeTruthy()

    const pending = await api.crashReports.getLatestPending()
    expect(pending).not.toBeNull()
    const reportId = String((pending as unknown as Record<string, unknown>).id ?? (pending as unknown as Record<string, unknown>).reportId ?? '')
    expect(reportId.length).toBeGreaterThan(0)

    await api.crashReports.dismiss({ reportId })
    const afterDismiss = await api.crashReports.getLatestPending()
    const afterId = afterDismiss
      ? String((afterDismiss as unknown as Record<string, unknown>).id ?? (afterDismiss as unknown as Record<string, unknown>).reportId ?? '')
      : ''
    expect(afterId).not.toBe(reportId)

    // 2. diagnostics.collectBundle writes real JSON file -> deleteBundle removes it
    const bundle = await api.diagnostics.collectBundle(5)
    expect(bundle).toBeTruthy()
    const bundleRec = bundle as unknown as Record<string, unknown>
    const bundlePath = String(bundleRec.bundlePath ?? bundleRec.filePath ?? bundleRec.path ?? '')
    const bundleId = String(
      bundleRec.ticketId ?? bundleRec.bundleSubmissionId ?? bundleRec.id ?? ''
    )
    expect(bundlePath.length > 0 || bundleId.length > 0).toBe(true)
    if (bundlePath) {
      expect(fs.existsSync(bundlePath)).toBe(true)
      const parsed = JSON.parse(fs.readFileSync(bundlePath, 'utf8'))
      expect(parsed).toBeTruthy()
    }
    if (bundleId) {
      await api.diagnostics.deleteBundle(bundleId)
      if (bundlePath) {
        expect(fs.existsSync(bundlePath)).toBe(false)
      }
    }

    // 3. updater.getVersion returns '0.1.0' & getLinuxPackageInstallInstructions returns real .deb/.AppImage commands
    const version = await api.updater.getVersion()
    expect(version).toBe('0.1.0')

    const linuxInstr = await api.updater.getLinuxPackageInstallInstructions()
    const instrJson = JSON.stringify(linuxInstr)
    expect(instrJson).toMatch(/\.deb|AppImage|dpkg|apt/i)

    // 4. plugin.consent & policy.approval.resolve fail cleanly (real Rust handlers, not unknown RPC!)
    const consentErr = await transport!
      .call('plugin.consent', {
        pluginId: 'nonexistent-plugin-rt',
        grantedCapabilities: ['fs:read']
      })
      .then((res) => ({ ok: true, res }))
      .catch((e: unknown) => ({ ok: false, msg: e instanceof Error ? e.message : String(e) }))
    expect(consentErr.ok || !String(consentErr.msg).includes('unknown RPC method')).toBe(true)

    const approvalErr = await transport!
      .call('policy.approval.resolve', {
        approvalId: 'nonexistent-approval-rt',
        resolution: 'deny'
      })
      .then((res) => ({ ok: true, res }))
      .catch((e: unknown) => ({ ok: false, msg: e instanceof Error ? e.message : String(e) }))
    expect(approvalErr.ok || !String(approvalErr.msg).includes('unknown RPC method')).toBe(true)
  })

  it('[claim:block3-browser-ssh-trackers-voice-notebook-extras] browser CDP, SSH targets CRUD, Jira/GitLab/Bitbucket, speech catalog & dictation, emulator/google, notebook python3 execution, hooks/permissions/shells/feedback', async () => {
    // 1. browser.cdp.detectBrowsers & status (and live tab roundtrip if Chromium found!)
    const detectedBrowsers = await transport!.call<unknown>('browser.cdp.detectBrowsers', {})
    const browserList = Array.isArray(detectedBrowsers)
      ? detectedBrowsers
      : ((detectedBrowsers as Record<string, unknown>)?.browsers as Array<Record<string, unknown>> ?? [])
    expect(Array.isArray(browserList)).toBe(true)

    const cdpStatus = await transport!.call<Record<string, unknown>>('browser.cdp.status', {})
    expect(cdpStatus).toBeTruthy()

    if (browserList.length > 0) {
      const tabRes = await transport!
        .call<Record<string, unknown>>('browser.cdp.tabCreate', {
          url: loopbackUrl
        })
        .catch(() => null)
      if (tabRes && (tabRes.tabId || tabRes.id)) {
        const tabId = String(tabRes.tabId ?? tabRes.id)
        try {
          await transport!.call('browser.cdp.goto', { tabId, url: loopbackUrl })
          const evalRes = await transport!.call<Record<string, unknown>>('browser.cdp.eval', {
            tabId,
            expression: 'document.title'
          })
          expect(JSON.stringify(evalRes)).toContain('Harpia Loopback Test')
          const shot = await transport!.call<Record<string, unknown>>(
            'browser.cdp.captureScreenshot',
            { tabId }
          )
          expect(shot).toBeTruthy()
        } finally {
          await transport!.call('browser.cdp.tabClose', { tabId }).catch(() => {})
        }
      }
    }

    // 2. ssh.addTarget -> listTargetSummaries -> updateTarget -> removeTarget
    const sshAdded = await api.ssh.addTarget({
      target: {
        label: 'Roundtrip Staging',
        host: 'staging.harpia.local',
        port: 2222,
        username: 'deploy'
      }
    } as Parameters<PreloadApi['ssh']['addTarget']>[0])
    const sshId = String(
      (sshAdded as unknown as Record<string, unknown>).id ??
        ((sshAdded as unknown as Record<string, unknown>).target as Record<string, unknown> | undefined)?.id ??
        ''
    )
    expect(sshId.length).toBeGreaterThan(0)

    const sshList = expectOk(
      await client.call<unknown>('ssh.listTargetSummaries', {}),
      'ssh.listTargetSummaries'
    )
    const sshArr = Array.isArray(sshList)
      ? sshList
      : ((sshList as Record<string, unknown>)?.targets as Array<Record<string, unknown>> ?? [])
    expect(sshArr.some((t) => String(t.id) === sshId)).toBe(true)

    const sshUpdated = await api.ssh.updateTarget({
      id: sshId,
      updates: {
        label: 'Roundtrip Staging Updated',
        port: 2200
      }
    } as Parameters<PreloadApi['ssh']['updateTarget']>[0])
    expect(sshUpdated).toBeTruthy()

    await api.ssh.removeTarget({ id: sshId })
    const sshListAfter = expectOk(
      await client.call<unknown>('ssh.listTargetSummaries', {}),
      'ssh.listTargetSummaries after remove'
    )
    const sshArrAfter = Array.isArray(sshListAfter)
      ? sshListAfter
      : ((sshListAfter as Record<string, unknown>)?.targets as Array<Record<string, unknown>> ?? [])
    expect(sshArrAfter.some((t) => String(t.id) === sshId)).toBe(false)

    // 3. jira.setQuickFilters / getQuickFilters + ui.setJiraQuickFilters/getJiraQuickFilters + jira.readStatus + gitlab.status + bitbucket.status
    await api.ui.setJiraQuickFilters!({
      statuses: ['In Progress', 'In Review']
    })
    const qfGot = await api.ui.getJiraQuickFilters!()
    expect(qfGot.statuses).toEqual(['In Progress', 'In Review'])
    const qfRpc = expectOk(
      await client.call<{ statuses: string[] }>('jira.getQuickFilters', {}),
      'jira.getQuickFilters'
    )
    expect(qfRpc.statuses).toEqual(['In Progress', 'In Review'])

    const jiraStatus = await transport!.call<Record<string, unknown>>('jira.ext.readStatus', {})
    expect(jiraStatus).toBeTruthy()

    const glStatus = await transport!.call<Record<string, unknown>>('gitlab.ext.status', {})
    expect(glStatus).toBeTruthy()

    const bbStatus = await transport!.call<Record<string, unknown>>('bitbucket.ext.status', {})
    expect(bbStatus).toBeTruthy()

    // 4. speech.ext.getCatalog + startDictation / feedAudio / cancelDictation
    const catalog = await api.speech.getCatalog()
    expect(catalog).toBeTruthy()

    const dictStart = await transport!.call<Record<string, unknown>>('speech.ext.startDictation', {
      modelId: 'default'
    })
    const dictSessionId = String(dictStart.dictationId ?? dictStart.sessionId ?? dictStart.id ?? '')
    expect(dictSessionId.length).toBeGreaterThan(0)
    await transport!.call('speech.ext.feedAudio', {
      dictationId: dictSessionId,
      audioBase64: Buffer.from(new Uint8Array(64)).toString('base64'),
      sampleRate: 16000,
      seq: 1
    })
    await transport!.call('speech.ext.cancelDictation', { dictationId: dictSessionId })

    // 5. emulator.availability & google.status
    const emuAvail = await transport!.call<Record<string, unknown>>('emulator.ext.availability', {})
    expect(emuAvail).toBeTruthy()

    const googleStatus = await transport!.call<Record<string, unknown>>('google.ext.status', {})
    expect(googleStatus).toBeTruthy()

    // 6. notebook.listPythonEnvironments + real python3 execute("print(21 * 2)") -> "42"
    const pyEnvs = await api.notebook.listPythonEnvironments({ cwd: demoRepoDir } as Parameters<
      PreloadApi['notebook']['listPythonEnvironments']
    >[0])
    expect(pyEnvs).toBeTruthy()

    let hasPython3 = false
    try {
      execFileSync('python3', ['--version'], { stdio: 'ignore' })
      hasPython3 = true
    } catch {
      hasPython3 = false
    }
    if (hasPython3) {
      const nbPath = path.join(demoRepoDir, 'roundtrip.ipynb')
      fs.writeFileSync(nbPath, JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }))
      const frames: unknown[] = []
      const unsubNb = api.notebook.onKernelFrame((evt) => {
        frames.push(evt)
      })
      try {
        await api.notebook.execute({
          filePath: nbPath,
          code: 'print(21 * 2)'
        })
      } finally {
        unsubNb()
      }
      expect(JSON.stringify(frames)).toContain('42')
    }

    // 7. hooks.check, developerPermissions.getStatus, extras.shells.status, feedback.submit
    const hooksCheck = await api.hooks.check(demoRepoDir)
    expect(hooksCheck).toBeTruthy()

    const devPerms = await api.developerPermissions.getStatus()
    expect(Array.isArray(devPerms)).toBe(true)

    const shellsStatus = await transport!.call<Record<string, unknown>>('extras.shells.status', {})
    expect(shellsStatus).toBeTruthy()

    const fbRes = await api.feedback.submit({
      category: 'bug',
      message: 'Roundtrip integration feedback submission',
      includeDiagnostics: false
    } as Parameters<PreloadApi['feedback']['submit']>[0])
    expect(fbRes).toBeTruthy()
  })
})
