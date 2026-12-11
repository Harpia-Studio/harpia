import { afterEach, describe, expect, it } from 'vitest'
import type {
  ApiKeyMeta,
  CliProfileMeta,
  HarpiaTransport,
  ScopedSecretMeta
} from '@harpia/protocol'
import { HarpiaRuntimeClient } from './harpia-runtime-client'
import {
  buildFailClosedShieldStatus,
  installHarpiaStudioApi,
  mapApiKeyMetaToEntry,
  mapCliProfileMetaToEntry,
  normalizeShieldStatus
} from './install-harpia-api'
import {
  buildSetScopedSecretParams,
  mapScopedSecretMetaToBindingSummary
} from './harpia-runtime-rpc-extended'

function createVaultTestTransport(options?: {
  failOnMethods?: Set<string>
  sandboxResponse?: Record<string, unknown>
}) {
  const calls: Array<{ method: string; params: unknown }> = []
  const secrets: ScopedSecretMeta[] = []
  const cliProfiles: CliProfileMeta[] = []
  const apiKeys: ApiKeyMeta[] = []
  const settings: Record<string, unknown> = {}
  let idSeq = 0

  const transport: HarpiaTransport = {
    kind: 'websocket',
    endpointLabel: 'vault-security-test',
    call: async <TResult,>(method: string, params?: unknown): Promise<TResult> => {
      calls.push({ method, params })
      if (options?.failOnMethods?.has(method)) {
        throw new Error(`simulated failure for ${method}`)
      }
      const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      if (method === 'vault.status') {
        return {
          posture: 'os-keychain',
          encryptionAvailable: true,
          protectionGap: null,
          secretCount: secrets.length,
          cliProfileCount: cliProfiles.length,
          apiKeyCount: apiKeys.length,
          sandboxAvailable: true,
          sandboxEngine: 'seatbelt'
        } as TResult
      }
      if (method === 'vault.sandbox.status') {
        return (
          options?.sandboxResponse ?? {
            enabled: true,
            available: true,
            platform: 'macos',
            backend: 'seatbelt'
          }
        ) as TResult
      }
      if (method === 'settings.get') {
        return { entries: { ...settings } } as TResult
      }
      if (method === 'settings.set') {
        settings[String(p.key)] = p.value
        return { ok: true } as TResult
      }
      if (method === 'vault.secret.set') {
        const meta: ScopedSecretMeta = {
          id: `sec-${++idSeq}`,
          name: String(p.name),
          scope: p.scope as ScopedSecretMeta['scope'],
          projectId: (p.projectId as string | null) ?? null,
          folderScope: (p.folderScope as string | null) ?? null,
          stage: (p.stage as ScopedSecretMeta['stage']) ?? 'runtime',
          exposure: (p.exposure as ScopedSecretMeta['exposure']) ?? 'sealed',
          binding: (p.binding as ScopedSecretMeta['binding']) ?? 'host-vault',
          externalRef: (p.externalRef as string | null) ?? null,
          updatedAtMs: 1_700_000_000_000
        }
        const idx = secrets.findIndex(
          (s) =>
            s.name === meta.name &&
            s.scope === meta.scope &&
            s.projectId === meta.projectId &&
            s.folderScope === meta.folderScope
        )
        if (idx >= 0) {
          secrets[idx] = { ...meta, id: secrets[idx].id }
          return secrets[idx] as TResult
        }
        secrets.push(meta)
        return meta as TResult
      }
      if (method === 'vault.secret.list') {
        return secrets.slice() as TResult
      }
      if (method === 'vault.secret.delete') {
        const idx = secrets.findIndex((s) => s.id === p.id)
        if (idx === -1) return false as TResult
        secrets.splice(idx, 1)
        return true as TResult
      }
      if (method === 'vault.cli.list') {
        return cliProfiles.slice() as TResult
      }
      if (method === 'vault.cli.add') {
        const existingIdx = cliProfiles.findIndex((c) => c.name === p.name)
        const meta: CliProfileMeta = {
          id: existingIdx >= 0 ? cliProfiles[existingIdx].id : `cli-${++idSeq}`,
          name: String(p.name),
          provider: p.provider as CliProfileMeta['provider'],
          executable: String(p.executable ?? p.provider),
          policy: (p.policy as CliProfileMeta['policy']) ?? 'ask',
          dailyLimit: typeof p.dailyLimit === 'number' ? p.dailyLimit : 100,
          fileCount: 0,
          envKeys: [],
          updatedAtMs: 1_700_000_000_000
        }
        if (existingIdx >= 0) {
          cliProfiles[existingIdx] = meta
        } else {
          cliProfiles.push(meta)
        }
        return meta as TResult
      }
      if (method === 'vault.cli.delete') {
        const idx = cliProfiles.findIndex((c) => c.id === p.id)
        if (idx === -1) return false as TResult
        cliProfiles.splice(idx, 1)
        return true as TResult
      }
      if (method === 'vault.apikey.list') {
        return apiKeys.slice() as TResult
      }
      if (method === 'vault.apikey.add') {
        const existingIdx = apiKeys.findIndex((k) => k.name === p.name)
        const meta: ApiKeyMeta = {
          id: existingIdx >= 0 ? apiKeys[existingIdx].id : `key-${++idSeq}`,
          name: String(p.name),
          envVar: String(p.envVar),
          allowedHosts: (p.allowedHosts as string[]) ?? [],
          allowedMethods: (p.allowedMethods as string[]) ?? ['GET', 'POST'],
          attachMode: (p.attachMode as ApiKeyMeta['attachMode']) ?? 'header',
          attachName: String(p.attachName ?? 'Authorization'),
          attachPrefix: (p.attachPrefix as string | null) ?? null,
          dailyLimit: typeof p.dailyLimit === 'number' ? p.dailyLimit : 500,
          updatedAtMs: 1_700_000_000_000
        }
        if (existingIdx >= 0) {
          apiKeys[existingIdx] = meta
        } else {
          apiKeys.push(meta)
        }
        return meta as TResult
      }
      if (method === 'vault.apikey.delete') {
        const idx = apiKeys.findIndex((k) => k.id === p.id)
        if (idx === -1) return false as TResult
        apiKeys.splice(idx, 1)
        return true as TResult
      }
      if (method === 'vault.apikey.reveal') {
        throw new Error('plaintext reveal is forbidden')
      }
      if (method === 'project.list' || method === 'workspace.list') {
        return [] as TResult
      }
      return { ok: true } as TResult
    },
    echoBinaryFrame: async () => ({ channelId: 0, opcode: 0, payload: new Uint8Array() }),
    subscribe: () => () => {},
    systemInfo: async () =>
      ({
        os: 'macos',
        arch: 'aarch64',
        version: '0.1.0',
        dataDir: '/tmp',
        hostname: 'test-host',
        defaultShell: '/bin/zsh',
        channel: 'dev'
      }) as unknown as Awaited<ReturnType<HarpiaTransport['systemInfo']>>,
    ping: async () => ({ ok: true, timestampMs: Date.now() }) as unknown as Awaited<ReturnType<HarpiaTransport['ping']>>
  }

  return { transport, calls, secrets, cliProfiles, apiKeys }
}

describe('P-SEC-06 Vault, API Keys, CLI Vault & Secret Binding security contracts', () => {
  const originalWindow = globalThis.window

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      globalThis.window = originalWindow
    }
  })

  it('maps SetScopedSecretParams accurately for project and folder scopes', () => {
    const projectParams = buildSetScopedSecretParams(
      {
        projectId: 'proj-1',
        name: 'STRIPE_SECRET_KEY',
        kind: 'host-vault',
        literalValue: 'sk_live_secret'
      },
      null
    )
    expect(projectParams).toEqual({
      name: 'STRIPE_SECRET_KEY',
      value: 'sk_live_secret',
      scope: 'project',
      projectId: 'proj-1',
      folderScope: null,
      stage: null,
      exposure: 'sealed',
      binding: 'host-vault',
      externalRef: null
    })

    const folderParams = buildSetScopedSecretParams(
      {
        projectId: 'proj-1',
        name: 'backend/api::DATABASE_URL',
        kind: 'host-vault',
        literalValue: 'postgres://secret'
      },
      null
    )
    expect(folderParams.scope).toBe('folder')
    expect(folderParams.folderScope).toBe('backend/api')
    expect(folderParams.name).toBe('DATABASE_URL')
    expect(folderParams.value).toBe('postgres://secret')
  })

  it('propagates vault.secret.set errors instead of returning { ok: true }', async () => {
    const { transport } = createVaultTestTransport({
      failOnMethods: new Set(['vault.secret.set'])
    })
    const client = new HarpiaRuntimeClient({ transport, environmentId: 'harpia-local' })

    const res = await client.call('project.setSecretBinding', {
      projectId: 'proj-1',
      name: 'DB_PASSWORD',
      kind: 'host-vault',
      literalValue: 'super-secret'
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('vault_secret_set_failed')
      expect(res.error.message).toContain('simulated failure')
    }
  })

  it('resolves secret id for project.deleteSecretBinding and propagates delete failures', async () => {
    const { transport, calls } = createVaultTestTransport()
    const client = new HarpiaRuntimeClient({ transport, environmentId: 'harpia-local' })

    const setRes = await client.call('project.setSecretBinding', {
      projectId: 'proj-1',
      name: 'backend::API_TOKEN',
      kind: 'host-vault',
      literalValue: 'tok-123'
    })
    expect(setRes.ok).toBe(true)

    const delRes = await client.call('project.deleteSecretBinding', {
      projectId: 'proj-1',
      name: 'backend::API_TOKEN'
    })
    expect(delRes.ok).toBe(true)
    if (delRes.ok) {
      expect(delRes.result).toEqual({ deleted: true })
    }
    const deleteCall = calls.find((c) => c.method === 'vault.secret.delete')
    expect(deleteCall?.params).toEqual({ id: 'sec-1' })

    const failEnv = createVaultTestTransport({
      failOnMethods: new Set(['vault.secret.delete'])
    })
    const failClient = new HarpiaRuntimeClient({
      transport: failEnv.transport,
      environmentId: 'harpia-local'
    })
    const failDel = await failClient.call('project.deleteSecretBinding', { id: 'sec-1' })
    expect(failDel.ok).toBe(false)
  })

  it('fails closed (enabled: false) on vault.sandbox.status errors and never hardcodes linux/bubblewrap', async () => {
    const { transport } = createVaultTestTransport({
      failOnMethods: new Set(['vault.sandbox.status'])
    })
    const client = new HarpiaRuntimeClient({ transport, environmentId: 'harpia-local' })

    const res = await client.call('vault.sandbox.status', {})
    expect(res.ok).toBe(true)
    if (res.ok) {
      const status = res.result as Record<string, unknown>
      expect(status.enabled).toBe(false)
      expect(status.available).toBe(false)
      expect(status.backend).not.toBe('bubblewrap')
      expect(status.platform).not.toBe('linux')
    }

    const macosStatus = normalizeShieldStatus({
      enabled: true,
      available: true,
      platform: 'macos',
      backend: 'seatbelt'
    })
    expect(macosStatus.platform).toBe('macos')
    expect(macosStatus.backend).toBe('seatbelt')
    expect(macosStatus.enabled).toBe(true)

    const failClosed = buildFailClosedShieldStatus('rpc failed')
    expect(failClosed.enabled).toBe(false)
    expect(failClosed.available).toBe(false)
  })

  it('maps real Rust CliProfileMeta and ApiKeyMeta fields accurately', () => {
    const cliEntry = mapCliProfileMetaToEntry({
      id: 'cli-1',
      name: 'prod-aws',
      provider: 'aws',
      executable: 'aws',
      policy: 'allow-readonly',
      dailyLimit: 50,
      fileCount: 2,
      envKeys: ['AWS_PROFILE'],
      updatedAtMs: 123456
    })
    expect(cliEntry.provider).toBe('aws')
    expect(cliEntry.accessMode).toBe('allow-readonly')
    expect(cliEntry.dailyLimit).toBe(50)
    expect(cliEntry.fileNames).toEqual(['AWS_PROFILE'])
    expect(cliEntry.updatedAt).toBe(123456)

    const keyEntry = mapApiKeyMetaToEntry({
      id: 'key-1',
      name: 'OPENAI_API_KEY',
      envVar: 'OPENAI_API_KEY',
      allowedHosts: ['api.openai.com'],
      allowedMethods: ['GET', 'POST'],
      attachMode: 'header',
      attachName: 'Authorization',
      attachPrefix: 'Bearer ',
      dailyLimit: 200,
      updatedAtMs: 654321
    })
    expect(keyEntry.attach).toEqual({
      kind: 'header',
      header: 'Authorization',
      prefix: 'Bearer '
    })
    expect(keyEntry.allowedHosts).toEqual(['api.openai.com'])
    expect(keyEntry.allowedMethods).toEqual(['GET', 'POST'])
    expect(keyEntry.envAllowed).toBe(true)
    expect(keyEntry.envName).toBe('OPENAI_API_KEY')
    expect(keyEntry.dailyLimit).toBe(200)

    const summary = mapScopedSecretMetaToBindingSummary({
      id: 'sec-2',
      name: 'DATABASE_URL',
      scope: 'folder',
      projectId: 'proj-1',
      folderScope: 'services/api',
      stage: 'runtime',
      exposure: 'sealed',
      binding: 'host-vault',
      externalRef: null,
      updatedAtMs: 999
    })
    expect(summary).toEqual({
      name: 'services/api::DATABASE_URL',
      kind: 'host-vault',
      updatedAt: 999
    })
  })

  it('wires full CRUD for cliVault, apiKeys, globalSecrets, and projects secret bindings on window.api', async () => {
    const { transport, calls } = createVaultTestTransport({
      sandboxResponse: {
        enabled: true,
        available: true,
        platform: 'macos',
        backend: 'seatbelt'
      }
    })
    const fakeWindow = {
      location: { origin: 'http://127.0.0.1:4173' },
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {}
      },
      addEventListener: () => {},
      removeEventListener: () => {}
    }
    ;(globalThis as Record<string, unknown>).window = fakeWindow

    installHarpiaStudioApi(transport)
    const api = (fakeWindow as unknown as { api: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> }).api

    // CLI Vault CRUD + real platform/backend from Rust
    const addedCli = (await api.cliVault.importFromHost({
      name: 'gh-work',
      provider: 'gh',
      accessMode: 'allow-readonly',
      dailyLimit: 75
    })) as { ok: boolean; entry: { id: string; provider: string; accessMode: string } }
    expect(addedCli.ok).toBe(true)
    expect(addedCli.entry.provider).toBe('gh')
    expect(addedCli.entry.accessMode).toBe('allow-readonly')

    const updatedCli = (await api.cliVault.update({
      id: addedCli.entry.id,
      name: 'gh-work',
      accessMode: 'never',
      dailyLimit: 10
    })) as { ok: boolean; entry: { accessMode: string; dailyLimit: number } }
    expect(updatedCli.ok).toBe(true)
    expect(updatedCli.entry.accessMode).toBe('never')

    const deletedCli = (await api.cliVault.delete({ id: addedCli.entry.id })) as { ok: boolean }
    expect(deletedCli.ok).toBe(true)

    const shield = (await api.cliVault.getShieldStatus()) as {
      enabled: boolean
      platform: string
      backend: string
    }
    expect(shield.enabled).toBe(true)
    expect(shield.platform).toBe('macos')
    expect(shield.backend).toBe('seatbelt')

    // API Keys CRUD + fail-closed reveal/copy
    const addedKey = (await api.apiKeys.add({
      name: 'STRIPE_API_KEY',
      service: 'Stripe',
      value: 'sk_test_12345',
      allowedHosts: ['api.stripe.com'],
      allowedMethods: ['GET', 'POST'],
      attach: { kind: 'header', header: 'Authorization', prefix: 'Bearer ' },
      envAllowed: true,
      dailyLimit: 100
    })) as { ok: boolean; entry: { id: string; name: string } }
    expect(addedKey.ok).toBe(true)
    expect(addedKey.entry.name).toBe('STRIPE_API_KEY')

    const revealRes = (await api.apiKeys.reveal({ id: addedKey.entry.id })) as {
      ok: boolean
      reason?: string
    }
    expect(revealRes.ok).toBe(false)
    expect(revealRes.reason).toBe('unavailable')

    const copyRes = (await api.apiKeys.copy({ id: addedKey.entry.id })) as {
      ok: boolean
      reason?: string
    }
    expect(copyRes.ok).toBe(false)

    const delKey = (await api.apiKeys.delete({ id: addedKey.entry.id })) as { ok: boolean }
    expect(delKey.ok).toBe(true)

    // Global secrets & project secret bindings
    const savedGlobal = (await api.cliVault.setGlobalSecretBinding({
      name: 'GLOBAL_TOKEN',
      literalValue: 'secret-val'
    })) as { name: string; kind: string }
    expect(savedGlobal.name).toBe('GLOBAL_TOKEN')
    expect(savedGlobal.kind).toBe('host-vault')

    const globalSnap = (await api.cliVault.getGlobalSecrets()) as {
      bindings: Array<{ name: string }>
    }
    expect(globalSnap.bindings.map((b) => b.name)).toContain('GLOBAL_TOKEN')

    const deletedGlobal = await api.cliVault.deleteGlobalSecretBinding({ name: 'GLOBAL_TOKEN' })
    expect(deletedGlobal).toBe(true)

    expect(calls.some((c) => c.method === 'vault.cli.add')).toBe(true)
    expect(calls.some((c) => c.method === 'vault.apikey.add')).toBe(true)
    expect(calls.some((c) => c.method === 'vault.apikey.delete')).toBe(true)
    expect(calls.some((c) => c.method === 'vault.secret.set')).toBe(true)
    expect(calls.some((c) => c.method === 'vault.secret.delete')).toBe(true)
  })
})
