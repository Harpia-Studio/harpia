import type {
  ApiKeyMeta,
  AuditEntryRecord,
  CliAccessPolicy,
  CliProfileMeta,
  CliProvider,
  HarpiaTransport,
  ScopedSecretMeta,
  VaultStatusInfo
} from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type { ApiKeysApi } from '../../preload/api/api-keys/api-keys-api'
import type { CliVaultApi } from '../../preload/api/cli-vault/cli-vault-api'
import type { AgentSecretApprovalRequest } from '../../shared/agent-secrets/agent-secret-approval-types'
import type {
  AgentSecretSandboxBackend,
  AgentSecretSandboxStatus
} from '../../shared/agent-secrets/agent-secret-sandbox'
import {
  createDefaultAgentSecretShieldConfig,
  normalizeAgentSecretShieldConfig,
  type AgentSecretShieldConfig
} from '../../shared/agent-secrets/file-protection-rules'
import { normalizeVaultScope, type VaultScope } from '../../shared/agent-secrets/vault-scope'
import type { ApiKeyHttpMethod } from '../../shared/api-keys/api-key-use-limits'
import type {
  ApiKeyAttach,
  ApiKeyEntry,
  ApiKeyFields
} from '../../shared/api-keys/api-keys-types'
import type {
  CliVaultEntry,
  CliVaultImportInput,
  CliVaultProviderId,
  CliVaultUpdateInput
} from '../../shared/cli-vault/cli-vault-types'
import type {
  CliInstallMethod,
  CliInstallState,
  CliInstallStatus,
  CliInstallUnsupportedReason
} from '../../shared/cli/cli-install-types'
import type { ProjectSecretDeclaration } from '../../shared/project/project-config-types'
import type {
  ProjectSecretBindingSummary,
  ProjectSecretProviderKind
} from '../../shared/project/secrets/project-secret-types'
import { mapScopedSecretMetaToBindingSummary } from '../harpia-runtime-rpc-extended'

function mapGlobalSecretMetaToSummary(meta: ScopedSecretMeta): ProjectSecretBindingSummary {
  const mapped = mapScopedSecretMetaToBindingSummary(meta)
  const kind: ProjectSecretProviderKind =
    mapped.kind === 'one-password' ? 'onepassword' : mapped.kind
  return {
    name: mapped.name,
    kind,
    ...(mapped.referenceDisplay ? { referenceDisplay: mapped.referenceDisplay } : {}),
    updatedAt: mapped.updatedAt
  }
}

export const DESKTOP_API_NAMESPACES = ['cli', 'cliVault', 'apiKeys'] as const

const GLOBAL_ENV_VARS_SETTINGS_KEY = 'vault.global.envVars'
const GLOBAL_DECLARATIONS_SETTINGS_KEY = 'vault.global.declarations'

export type TauriInvokeFn = (
  cmd: string,
  args?: Record<string, unknown>
) => Promise<unknown> | null

function detectDesktopPlatform(): NodeJS.Platform {
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase()
    if (ua.includes('mac')) return 'darwin'
    if (ua.includes('win')) return 'win32'
  }
  return 'linux'
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function normalizeCliState(raw: unknown, supported: boolean): CliInstallState {
  if (
    raw === 'installed' ||
    raw === 'not_installed' ||
    raw === 'stale' ||
    raw === 'conflict' ||
    raw === 'unsupported'
  ) {
    return raw
  }
  return supported ? 'not_installed' : 'unsupported'
}

function normalizeCliMethod(raw: unknown): CliInstallMethod | null {
  return raw === 'symlink' || raw === 'wrapper' ? raw : null
}

function normalizeCliUnsupportedReason(raw: unknown): CliInstallUnsupportedReason | null {
  if (
    raw === 'platform_not_supported' ||
    raw === 'launcher_missing' ||
    raw === 'launch_mode_unavailable' ||
    raw === 'wsl_unreachable'
  ) {
    return raw
  }
  return null
}

function normalizeCliInstallStatus(
  raw: unknown,
  fallbackDetail?: string
): CliInstallStatus {
  const rec = asRecord(raw)
  const platform =
    typeof rec.platform === 'string' && rec.platform.trim()
      ? (rec.platform.trim() as NodeJS.Platform)
      : detectDesktopPlatform()
  const supported =
    typeof rec.supported === 'boolean'
      ? rec.supported
      : rec.installed === true || rec.state === 'installed' || rec.state === 'not_installed'
  const rawState =
    rec.state ?? (rec.installed === true ? 'installed' : supported ? 'not_installed' : 'unsupported')
  const state = normalizeCliState(rawState, supported)
  return {
    platform,
    commandName:
      typeof rec.commandName === 'string' && rec.commandName.trim()
        ? rec.commandName.trim()
        : 'harpia',
    commandPath: typeof rec.commandPath === 'string' ? rec.commandPath : null,
    pathDirectory: typeof rec.pathDirectory === 'string' ? rec.pathDirectory : null,
    pathConfigured: typeof rec.pathConfigured === 'boolean' ? rec.pathConfigured : null,
    launcherPath: typeof rec.launcherPath === 'string' ? rec.launcherPath : null,
    installMethod: normalizeCliMethod(rec.installMethod),
    supported,
    state,
    currentTarget: typeof rec.currentTarget === 'string' ? rec.currentTarget : null,
    unsupportedReason:
      state === 'unsupported'
        ? normalizeCliUnsupportedReason(rec.unsupportedReason) ?? 'launch_mode_unavailable'
        : null,
    detail:
      typeof rec.detail === 'string' && rec.detail.trim()
        ? rec.detail.trim()
        : fallbackDetail ?? null
  }
}

export function createDesktopCliApi(tauriInvoke: TauriInvokeFn): PreloadApi['cli'] {
  const invokeCli = async (
    cmd: 'harpia_cli_status' | 'harpia_cli_install' | 'harpia_cli_remove',
    args: Record<string, unknown> = {}
  ): Promise<CliInstallStatus> => {
    const pending = tauriInvoke(cmd, args)
    if (!pending) {
      return normalizeCliInstallStatus(
        { supported: false, state: 'unsupported', unsupportedReason: 'launch_mode_unavailable' },
        'Local CLI bridge is not attached in this session.'
      )
    }
    try {
      const result = await pending
      return normalizeCliInstallStatus(result)
    } catch (err) {
      return normalizeCliInstallStatus(
        { supported: false, state: 'unsupported', unsupportedReason: 'launcher_missing' },
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  return {
    getInstallStatus: () => invokeCli('harpia_cli_status', {}),
    install: () => invokeCli('harpia_cli_install', {}),
    remove: () => invokeCli('harpia_cli_remove', {}),
    getWslInstallStatus: (args?: { distro?: string | null; wakeWslDistro?: boolean }) =>
      invokeCli('harpia_cli_status', {
        wsl: true,
        ...(args?.distro !== undefined ? { distro: args.distro } : {}),
        ...(args?.wakeWslDistro !== undefined ? { wakeWslDistro: Boolean(args.wakeWslDistro) } : {})
      }),
    installWsl: (args?: { distro?: string | null }) =>
      invokeCli('harpia_cli_install', {
        wsl: true,
        ...(args?.distro !== undefined ? { distro: args.distro } : {})
      }),
    removeWsl: (args?: { distro?: string | null }) =>
      invokeCli('harpia_cli_remove', {
        wsl: true,
        ...(args?.distro !== undefined ? { distro: args.distro } : {})
      })
  }
}

function classifyVaultErrorReason(err: unknown): 'invalid' | 'duplicate' | 'unavailable' {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (msg.includes('duplicate') || msg.includes('already exists')) {
    return 'duplicate'
  }
  if (
    msg.includes('invalid') ||
    msg.includes('required') ||
    msg.includes('empty') ||
    msg.includes('forbidden')
  ) {
    return 'invalid'
  }
  return 'unavailable'
}

function isNotFoundError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return msg.includes('not found') || msg.includes('not-found') || msg.includes('missing')
}

function extractScopePayload(scope?: VaultScope | null): {
  scope: 'global' | 'project' | 'folder'
  projectId: string | null
  folderPath: string | null
} {
  if (!scope || scope.kind === 'global') {
    return { scope: 'global', projectId: null, folderPath: null }
  }
  if (scope.kind === 'project') {
    return {
      scope: 'project',
      projectId: scope.projectId.trim() || null,
      folderPath: null
    }
  }
  return {
    scope: 'folder',
    projectId: scope.projectId?.trim() || null,
    folderPath: scope.pathScope.trim() || null
  }
}

function reconstructScope(raw: Record<string, unknown>, fallback?: VaultScope): VaultScope | undefined {
  if (raw.scope && typeof raw.scope === 'object' && !Array.isArray(raw.scope)) {
    return normalizeVaultScope(raw.scope)
  }
  const kind = typeof raw.scope === 'string' ? raw.scope : undefined
  const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : ''
  const folderPath =
    typeof raw.folderPath === 'string'
      ? raw.folderPath.trim()
      : typeof raw.folderScope === 'string'
        ? raw.folderScope.trim()
        : typeof raw.pathScope === 'string'
          ? raw.pathScope.trim()
          : ''
  if (kind === 'folder' || folderPath) {
    return normalizeVaultScope({
      kind: 'folder',
      ...(projectId ? { projectId } : {}),
      pathScope: folderPath
    })
  }
  if (kind === 'project' || projectId) {
    return normalizeVaultScope({ kind: 'project', projectId })
  }
  return fallback
}

function mapCliProfileToEntry(
  item: CliProfileMeta & Record<string, unknown>,
  fallbackScope?: VaultScope
): CliVaultEntry {
  const updatedAt = typeof item.updatedAtMs === 'number' ? item.updatedAtMs : Date.now()
  const scope = reconstructScope(item, fallbackScope)
  return {
    id: item.id,
    name: item.name,
    provider: item.provider as CliVaultProviderId,
    accountLabel:
      typeof item.accountLabel === 'string' && item.accountLabel.trim()
        ? item.accountLabel.trim()
        : item.executable || item.name,
    defaultArgs: Array.isArray(item.defaultArgs) ? item.defaultArgs.map(String) : [],
    accessMode: item.policy,
    dailyLimit: item.dailyLimit > 0 ? item.dailyLimit : null,
    usage: null,
    fileNames: Array.isArray(item.envKeys) ? item.envKeys.map(String) : [],
    ...(scope ? { scope } : {}),
    createdAt: typeof item.createdAtMs === 'number' ? item.createdAtMs : updatedAt,
    updatedAt,
    lastUsedAt: typeof item.lastUsedAtMs === 'number' ? item.lastUsedAtMs : null
  }
}

function mapApiKeyToEntry(
  item: ApiKeyMeta & Record<string, unknown>,
  serviceOverride?: string,
  fallbackScope?: VaultScope
): ApiKeyEntry {
  const updatedAt = typeof item.updatedAtMs === 'number' ? item.updatedAtMs : Date.now()
  const attach: ApiKeyAttach =
    item.attachMode === 'query'
      ? { kind: 'query', param: item.attachName || 'api_key' }
      : {
          kind: 'header',
          header: item.attachName || 'Authorization',
          ...(item.attachPrefix ? { prefix: item.attachPrefix } : {})
        }
  const allowedMethods = (
    Array.isArray(item.allowedMethods) && item.allowedMethods.length > 0
      ? item.allowedMethods
      : ['GET', 'POST']
  ) as ApiKeyHttpMethod[]
  const scope = reconstructScope(item, fallbackScope)
  const rawService =
    typeof item.service === 'string' && item.service.trim() ? item.service.trim() : undefined
  return {
    id: item.id,
    name: item.name,
    service: serviceOverride?.trim() || rawService || item.name,
    allowedHosts: Array.isArray(item.allowedHosts) ? item.allowedHosts.map(String) : [],
    attach,
    envAllowed:
      typeof item.envAllowed === 'boolean' ? item.envAllowed : Boolean(item.envVar),
    envName: item.envVar || item.name,
    agentAccess: { mode: 'ask' },
    allowedMethods,
    dailyLimit: item.dailyLimit > 0 ? item.dailyLimit : null,
    ...(scope ? { scope } : {}),
    createdAt: typeof item.createdAtMs === 'number' ? item.createdAtMs : updatedAt,
    updatedAt,
    lastUsedAt: typeof item.lastUsedAtMs === 'number' ? item.lastUsedAtMs : null,
    usage: null
  }
}

function mapPolicyApprovalToSecretRequest(raw: unknown): AgentSecretApprovalRequest | null {
  const rec = asRecord(raw)
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return null
  const profile = typeof rec.profile === 'string' ? rec.profile : typeof rec.subject === 'string' ? rec.subject : ''
  const command = typeof rec.command === 'string' ? rec.command : typeof rec.action === 'string' ? rec.action : ''
  const scope = typeof rec.scope === 'string' ? rec.scope : ''
  const detailLines: string[] = []
  if (scope) detailLines.push(`Scope: ${scope}`)
  if (profile) detailLines.push(`Profile: ${profile}`)
  if (Array.isArray(rec.secrets) && rec.secrets.length > 0) {
    detailLines.push(`Secrets: ${rec.secrets.map(String).join(', ')}`)
  }
  if (command) detailLines.push(`Command: ${command}`)
  if (typeof rec.reason === 'string' && rec.reason.trim()) {
    detailLines.push(rec.reason.trim())
  }
  const detail =
    typeof rec.detail === 'string' && rec.detail.trim()
      ? rec.detail.trim()
      : detailLines.join('\n')
  return {
    id,
    title:
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : 'Secret Access Approval',
    message:
      typeof rec.message === 'string' && rec.message.trim()
        ? rec.message.trim()
        : profile
          ? `An agent requested access to vaulted profile "${profile}".`
          : 'An agent requested access to a protected secret.',
    detail,
    denyLabel: typeof rec.denyLabel === 'string' && rec.denyLabel ? rec.denyLabel : 'Deny',
    allowLabel: typeof rec.allowLabel === 'string' && rec.allowLabel ? rec.allowLabel : 'Allow once',
    createdAt:
      typeof rec.createdAtMs === 'number' && Number.isFinite(rec.createdAtMs)
        ? rec.createdAtMs
        : typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)
          ? rec.createdAt
          : Date.now()
  }
}

function normalizeSandboxBackend(raw: unknown): AgentSecretSandboxBackend {
  if (raw === 'bubblewrap' || raw === 'seatbelt' || raw === 'none') {
    return raw
  }
  return 'none'
}

function buildShieldStatus(
  sandboxRaw: unknown,
  shieldModeRaw: unknown
): AgentSecretSandboxStatus {
  const sandbox = asRecord(sandboxRaw)
  const shield = asRecord(shieldModeRaw)
  const rawConfig =
    shield.config && typeof shield.config === 'object'
      ? shield.config
      : {
          ...createDefaultAgentSecretShieldConfig(),
          ...(typeof shield.enabled === 'boolean'
            ? { enabled: shield.enabled }
            : typeof sandbox.enabled === 'boolean'
              ? { enabled: sandbox.enabled }
              : {}),
          ...(typeof shield.softScrubEnabled === 'boolean'
            ? { softScrubEnabled: shield.softScrubEnabled }
            : {}),
          ...(typeof shield.isolatePid === 'boolean' ? { isolatePid: shield.isolatePid } : {}),
          ...(Array.isArray(shield.disabledHomeSubpaths)
            ? { disabledHomeSubpaths: shield.disabledHomeSubpaths }
            : {}),
          ...(Array.isArray(shield.fileRules) ? { fileRules: shield.fileRules } : {})
        }
  const config = normalizeAgentSecretShieldConfig(rawConfig)
  const available = Boolean(sandbox.available)
  const backend = normalizeSandboxBackend(sandbox.backend)
  const platform =
    typeof sandbox.platform === 'string' && sandbox.platform.trim()
      ? (sandbox.platform.trim() as NodeJS.Platform)
      : detectDesktopPlatform()
  const enabled = available && (typeof shield.enabled === 'boolean' ? shield.enabled : config.enabled)
  const finalConfig: AgentSecretShieldConfig = {
    ...config,
    enabled
  }
  const detail =
    typeof sandbox.detail === 'string' && sandbox.detail.trim()
      ? sandbox.detail.trim()
      : available
        ? enabled
          ? `${backend} OS sandbox active (${platform})`
          : `${backend} OS sandbox ready (${platform})`
        : `OS sandbox unavailable (${platform})`

  return {
    available,
    enabled,
    backend,
    platform,
    pidIsolation: finalConfig.isolatePid,
    hiddenPaths: Array.isArray(sandbox.hiddenPaths) ? sandbox.hiddenPaths.map(String) : [],
    detail,
    homePathOptions: Array.isArray(sandbox.homePathOptions)
      ? (sandbox.homePathOptions as AgentSecretSandboxStatus['homePathOptions'])
      : [],
    config: finalConfig
  }
}

export function createDesktopCliVaultOverrides(
  transport: HarpiaTransport,
  baseApi?: Record<string, unknown>
): CliVaultApi & {
  add: (
    args: CliVaultImportInput & {
      executable?: string | null
      envSecrets?: Record<string, string> | null
    }
  ) => ReturnType<CliVaultApi['importFromHost']>
} {
  const readSettingsEntries = async (): Promise<Record<string, unknown>> => {
    const raw = await transport
      .call<{ entries?: Record<string, unknown> } | Record<string, unknown>>('settings.get', {})
      .catch(() => ({}))
    if (
      raw &&
      typeof raw === 'object' &&
      'entries' in raw &&
      raw.entries &&
      typeof raw.entries === 'object'
    ) {
      return raw.entries as Record<string, unknown>
    }
    return asRecord(raw)
  }

  const getShieldStatus = async (): Promise<AgentSecretSandboxStatus> => {
    try {
      const [sandboxRes, shieldModeRes] = await Promise.all([
        transport.call<Record<string, unknown>>('vault.sandbox.status', {}),
        transport.call<Record<string, unknown>>('policy.shield.getMode', {}).catch(() => ({}))
      ])
      return buildShieldStatus(sandboxRes, shieldModeRes)
    } catch (err) {
      return {
        available: false,
        enabled: false,
        backend: 'none',
        platform: detectDesktopPlatform(),
        pidIsolation: false,
        hiddenPaths: [],
        detail: err instanceof Error ? err.message : 'Unable to read OS sandbox status',
        homePathOptions: [],
        config: createDefaultAgentSecretShieldConfig()
      }
    }
  }

  const updateShieldConfig = async (
    patch: Partial<AgentSecretShieldConfig>
  ): Promise<AgentSecretSandboxStatus> => {
    const current = await getShieldStatus()
    const currentConfig = current.config ?? createDefaultAgentSecretShieldConfig()
    const nextConfig: AgentSecretShieldConfig = normalizeAgentSecretShieldConfig({
      ...currentConfig,
      ...patch
    })
    const updatedMode = await transport
      .call<Record<string, unknown>>('policy.shield.updateConfig', nextConfig)
      .catch(() => ({ enabled: nextConfig.enabled, config: nextConfig }))
    const sandboxRes = await transport
      .call<Record<string, unknown>>('vault.sandbox.status', {})
      .catch(() => ({
        available: current.available,
        backend: current.backend,
        platform: current.platform,
        hiddenPaths: current.hiddenPaths,
        homePathOptions: current.homePathOptions,
        detail: current.detail
      }))
    return buildShieldStatus(sandboxRes, {
      ...asRecord(updatedMode),
      enabled: nextConfig.enabled,
      config: nextConfig
    })
  }

  const addCliProfile = async (
    args: CliVaultImportInput & {
      executable?: string | null
      envSecrets?: Record<string, string> | null
    }
  ) => {
    try {
      const scopeFields = extractScopePayload(args.scope)
      const saved = await transport.call<CliProfileMeta & Record<string, unknown>>(
        'vault.cli.add',
        {
          name: String(args.name ?? '').trim(),
          provider: args.provider as CliProvider,
          executable: args.customConfig?.binary?.trim() || args.executable?.trim() || null,
          policy: (args.accessMode ?? 'ask') as CliAccessPolicy,
          dailyLimit:
            typeof args.dailyLimit === 'number' && Number.isFinite(args.dailyLimit)
              ? args.dailyLimit
              : null,
          envSecrets: args.envSecrets ?? null,
          ...(args.accountLabel ? { accountLabel: args.accountLabel } : {}),
          ...(Array.isArray(args.defaultArgs) ? { defaultArgs: args.defaultArgs } : {}),
          ...(args.customConfig ? { customConfig: args.customConfig } : {}),
          ...(args.removeSourceAfterImport !== undefined
            ? { removeSourceAfterImport: Boolean(args.removeSourceAfterImport) }
            : {}),
          ...scopeFields
        }
      )
      return { ok: true as const, entry: mapCliProfileToEntry(saved, args.scope) }
    } catch (err) {
      return {
        ok: false as const,
        reason: classifyVaultErrorReason(err),
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

  const baseCliVault = asRecord(baseApi?.cliVault)

  return {
    getStatus: async () => {
      try {
        const st = await transport.call<VaultStatusInfo>('vault.status', {})
        return st?.encryptionAvailable
          ? { available: true as const }
          : {
              available: false as const,
              reason: st?.protectionGap ?? 'Encrypted vault sealing is unavailable.'
            }
      } catch (err) {
        return {
          available: false as const,
          reason: err instanceof Error ? err.message : String(err)
        }
      }
    },

    getShieldStatus,

    setShieldEnabled: async ({ enabled }: { enabled: boolean }) =>
      updateShieldConfig({ enabled: Boolean(enabled) }),

    updateShieldConfig,

    listPendingApprovals: async () => {
      const raw = await transport
        .call<Array<Record<string, unknown>>>('policy.approval.list', {})
        .catch(() => [] as Array<Record<string, unknown>>)
      if (!Array.isArray(raw)) return []
      return raw
        .map(mapPolicyApprovalToSecretRequest)
        .filter((item): item is AgentSecretApprovalRequest => item !== null)
    },

    respondApproval: async (args: { id: string; allowed: boolean }) => {
      try {
        await transport.call('policy.approval.resolve', {
          id: args.id,
          decision: args.allowed ? 'allow_once' : 'deny',
          allowed: Boolean(args.allowed)
        })
        return true
      } catch {
        return false
      }
    },

    onSecretApprovalRequest: (cb: (request: AgentSecretApprovalRequest) => void) => {
      if (!transport.subscribe) return () => {}
      return transport.subscribe('policy.approval.requested', (evt) => {
        const mapped = mapPolicyApprovalToSecretRequest(evt?.payload)
        if (mapped) {
          cb(mapped)
        }
      })
    },

    onSecretApprovalResolved: (cb: (payload: { id: string }) => void) => {
      if (!transport.subscribe) return () => {}
      return transport.subscribe('policy.approval.resolved', (evt) => {
        const rec = asRecord(evt?.payload)
        const id = typeof rec.id === 'string' ? rec.id.trim() : ''
        if (id) {
          cb({ id })
        }
      })
    },

    pickDotenvFile: async () => {
      const basePick = baseCliVault.pickDotenvFile as
        | (() => ReturnType<CliVaultApi['pickDotenvFile']>)
        | undefined
      if (typeof basePick === 'function') {
        return basePick()
      }
      return { canceled: true as const }
    },

    list: async () => {
      try {
        const res = await transport.call<
          Array<CliProfileMeta & Record<string, unknown>> | { profiles?: Array<CliProfileMeta & Record<string, unknown>> }
        >('vault.cli.list', {})
        const raw = Array.isArray(res) ? res : (res?.profiles ?? [])
        return { ok: true as const, value: raw.map((item) => mapCliProfileToEntry(item)) }
      } catch (err) {
        return {
          ok: false as const,
          reason: 'unavailable' as const,
          message: err instanceof Error ? err.message : String(err)
        }
      }
    },

    add: addCliProfile,

    importFromHost: addCliProfile,

    signIn: async (args) =>
      addCliProfile({
        name: args.name,
        provider: args.provider,
        accountLabel: args.accountLabel,
        defaultArgs: args.defaultArgs,
        accessMode: args.accessMode,
        dailyLimit: args.dailyLimit,
        scope: args.scope
      }),

    update: async (args: CliVaultUpdateInput) => {
      try {
        const scopeFields = extractScopePayload(args.scope)
        const saved = await transport.call<CliProfileMeta & Record<string, unknown>>(
          'vault.cli.update',
          {
            id: args.id,
            name: args.name.trim(),
            ...(args.accountLabel !== undefined ? { accountLabel: args.accountLabel } : {}),
            ...(args.defaultArgs !== undefined ? { defaultArgs: args.defaultArgs } : {}),
            executable: args.customConfig?.binary?.trim() || null,
            policy: args.accessMode as CliAccessPolicy,
            dailyLimit: args.dailyLimit === null ? 0 : args.dailyLimit,
            ...(args.botAccess !== undefined ? { botAccess: args.botAccess } : {}),
            ...(args.customConfig !== undefined ? { customConfig: args.customConfig } : {}),
            ...scopeFields
          }
        )
        if (!saved || typeof saved.policy !== 'string') {
          const list = await transport.call<CliProfileMeta[]>('vault.cli.list', {}).catch(() => [])
          const existing = (Array.isArray(list) ? list : []).find((p) => p.id === args.id)
          if (existing) {
            const fallbackSaved = await transport.call<CliProfileMeta & Record<string, unknown>>(
              'vault.cli.add',
              {
                name: args.name.trim() || existing.name,
                provider: existing.provider,
                executable: args.customConfig?.binary?.trim() || existing.executable || null,
                policy: args.accessMode as CliAccessPolicy,
                dailyLimit: args.dailyLimit === null ? 0 : args.dailyLimit,
                envSecrets: null
              }
            )
            return { ok: true as const, entry: mapCliProfileToEntry(fallbackSaved, args.scope) }
          }
        }
        return { ok: true as const, entry: mapCliProfileToEntry(saved, args.scope) }
      } catch (err) {
        if (isNotFoundError(err)) {
          return { ok: false as const, reason: 'not-found' as const }
        }
        return {
          ok: false as const,
          reason: classifyVaultErrorReason(err),
          message: err instanceof Error ? err.message : String(err)
        }
      }
    },

    resyncFromHost: async (args: { id: string; removeSourceAfterImport?: boolean }) => {
      try {
        const saved = await transport.call<CliProfileMeta & Record<string, unknown>>(
          'vault.cli.resync',
          {
            id: args.id,
            removeSourceAfterImport: Boolean(args.removeSourceAfterImport)
          }
        )
        return { ok: true as const, entry: mapCliProfileToEntry(saved) }
      } catch (err) {
        if (isNotFoundError(err)) {
          return { ok: false as const, reason: 'not-found' as const }
        }
        return {
          ok: false as const,
          reason: classifyVaultErrorReason(err),
          message: err instanceof Error ? err.message : String(err)
        }
      }
    },

    delete: async (args: { id: string }) => {
      try {
        const deleted = await transport.call<boolean>('vault.cli.delete', { id: args.id })
        if (!deleted) {
          return { ok: false as const, reason: 'not-found' as const }
        }
        return { ok: true as const, value: true as const }
      } catch (err) {
        if (isNotFoundError(err)) {
          return { ok: false as const, reason: 'not-found' as const }
        }
        return {
          ok: false as const,
          reason: 'unavailable' as const,
          message: err instanceof Error ? err.message : String(err)
        }
      }
    },

    listAudit: async (args: { entryId?: string } = {}) => {
      try {
        const entries = await transport.call<AuditEntryRecord[]>('vault.audit.list', {
          limit: 100
        })
        const list = Array.isArray(entries) ? entries : []
        return list
          .filter((e) => e.kind === 'cli' || e.kind === 'cli-vault')
          .filter((e) => !args.entryId || e.subject === args.entryId)
          .map((e) => ({
            at: e.timestampMs,
            entryId: args.entryId ?? null,
            profileName: e.subject,
            provider: 'custom' as const,
            caller: { kind: 'local-cli' as const, id: e.action || null, verified: true },
            action: 'cli-run' as const,
            approval: 'none' as const,
            useId: e.useId,
            result: e.detail ? `${e.status}: ${e.detail}` : e.status
          }))
      } catch {
        return null
      }
    },

    getGlobalSecrets: async () => {
      const [secrets, settingsEntries] = await Promise.all([
        transport.call<ScopedSecretMeta[]>('vault.secret.list', { projectId: null }),
        readSettingsEntries()
      ])
      const globalMeta = (Array.isArray(secrets) ? secrets : []).filter(
        (item) => item.scope === 'global'
      )
      const bindings = globalMeta.map(mapGlobalSecretMetaToSummary)
      const rawEnvVars = settingsEntries[GLOBAL_ENV_VARS_SETTINGS_KEY]
      const envVars: Record<string, string> =
        rawEnvVars && typeof rawEnvVars === 'object' && !Array.isArray(rawEnvVars)
          ? Object.fromEntries(
              Object.entries(rawEnvVars as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string'
              )
            )
          : {}
      const rawDecls = settingsEntries[GLOBAL_DECLARATIONS_SETTINGS_KEY]
      const storedDecls: ProjectSecretDeclaration[] = Array.isArray(rawDecls)
        ? (rawDecls as ProjectSecretDeclaration[])
        : []
      const seenNames = new Set(storedDecls.map((d) => d.name))
      const secretDeclarations: ProjectSecretDeclaration[] = [
        ...storedDecls,
        ...globalMeta
          .filter((m) => !seenNames.has(m.name))
          .map((m) => ({
            name: m.name,
            required: false,
            agentExposure: m.exposure
          }))
      ]
      return { envVars, secretDeclarations, bindings }
    },

    saveGlobalEnvVars: async ({ envVars }: { envVars: Record<string, string> }) => {
      await transport.call('settings.set', {
        key: GLOBAL_ENV_VARS_SETTINGS_KEY,
        value: envVars
      })
      return true
    },

    saveGlobalSecretDeclarations: async ({
      declarations
    }: {
      declarations: ProjectSecretDeclaration[]
    }) => {
      await transport.call('settings.set', {
        key: GLOBAL_DECLARATIONS_SETTINGS_KEY,
        value: declarations
      })
      return true
    },

    setGlobalSecretBinding: async (args: { name: string; literalValue: string }) => {
      const saved = await transport.call<ScopedSecretMeta>('vault.secret.set', {
        name: args.name.trim(),
        value: args.literalValue,
        scope: 'global',
        projectId: null,
        folderScope: null,
        stage: null,
        exposure: 'sealed',
        binding: 'host-vault',
        externalRef: null
      })
      return mapGlobalSecretMetaToSummary(saved)
    },

    deleteGlobalSecretBinding: async (args: { name: string }) => {
      const list = await transport.call<ScopedSecretMeta[]>('vault.secret.list', {
        projectId: null
      })
      const match = (Array.isArray(list) ? list : []).find(
        (item) => item.scope === 'global' && item.name === args.name.trim()
      )
      if (!match) {
        return false
      }
      return Boolean(await transport.call<boolean>('vault.secret.delete', { id: match.id }))
    }
  }
}

export function createDesktopApiKeysOverrides(transport: HarpiaTransport): ApiKeysApi {
  return {
    getStatus: async () => {
      try {
        const st = await transport.call<VaultStatusInfo>('vault.status', {})
        return st?.encryptionAvailable
          ? { available: true as const }
          : {
              available: false as const,
              reason: st?.protectionGap ?? 'Encrypted vault sealing is unavailable.'
            }
      } catch (err) {
        return {
          available: false as const,
          reason: err instanceof Error ? err.message : String(err)
        }
      }
    },

    list: async () => {
      try {
        const res = await transport.call<
          Array<ApiKeyMeta & Record<string, unknown>> | { keys?: Array<ApiKeyMeta & Record<string, unknown>> }
        >('vault.apikey.list', {})
        const raw = Array.isArray(res) ? res : (res?.keys ?? [])
        return { ok: true as const, value: raw.map((item) => mapApiKeyToEntry(item)) }
      } catch (err) {
        return {
          ok: false as const,
          reason: 'unavailable' as const,
          message: err instanceof Error ? err.message : String(err)
        }
      }
    },

    add: async (args: ApiKeyFields & { value: string; note?: string }) => {
      try {
        const scopeFields = extractScopePayload(args.scope)
        const saved = await transport.call<ApiKeyMeta & Record<string, unknown>>(
          'vault.apikey.add',
          {
            name: args.name.trim(),
            service: args.service?.trim() || args.name.trim(),
            envVar: (args.envName?.trim() || args.name).trim(),
            secretValue: args.value,
            ...(args.note !== undefined ? { note: args.note } : {}),
            allowedHosts: Array.isArray(args.allowedHosts) ? args.allowedHosts : [],
            allowedMethods:
              Array.isArray(args.allowedMethods) && args.allowedMethods.length > 0
                ? args.allowedMethods
                : null,
            attachMode: args.attach?.kind === 'query' ? 'query' : 'header',
            attachName:
              args.attach?.kind === 'query'
                ? args.attach.param
                : args.attach?.header || 'Authorization',
            attachPrefix:
              args.attach?.kind === 'header' ? (args.attach.prefix ?? null) : null,
            envAllowed: Boolean(args.envAllowed),
            agentAccess: args.agentAccess,
            dailyLimit:
              typeof args.dailyLimit === 'number' && Number.isFinite(args.dailyLimit)
                ? args.dailyLimit
                : null,
            ...scopeFields
          }
        )
        return { ok: true as const, entry: mapApiKeyToEntry(saved, args.service, args.scope) }
      } catch (err) {
        return {
          ok: false as const,
          reason: classifyVaultErrorReason(err),
          message: err instanceof Error ? err.message : String(err)
        }
      }
    },

    update: async (args: ApiKeyFields & { id: string; value?: string; note?: string }) => {
      try {
        const scopeFields = extractScopePayload(args.scope)
        const hasNewSecret = typeof args.value === 'string' && args.value.length > 0
        const saved = await transport.call<ApiKeyMeta & Record<string, unknown>>(
          'vault.apikey.update',
          {
            id: args.id,
            name: args.name.trim(),
            service: args.service?.trim() || args.name.trim(),
            envVar: (args.envName?.trim() || args.name).trim(),
            ...(hasNewSecret ? { secretValue: args.value } : {}),
            ...(args.note !== undefined ? { note: args.note } : {}),
            allowedHosts: Array.isArray(args.allowedHosts) ? args.allowedHosts : [],
            allowedMethods:
              Array.isArray(args.allowedMethods) && args.allowedMethods.length > 0
                ? args.allowedMethods
                : null,
            attachMode: args.attach?.kind === 'query' ? 'query' : 'header',
            attachName:
              args.attach?.kind === 'query'
                ? args.attach.param
                : args.attach?.header || 'Authorization',
            attachPrefix:
              args.attach?.kind === 'header' ? (args.attach.prefix ?? null) : null,
            envAllowed: Boolean(args.envAllowed),
            agentAccess: args.agentAccess,
            dailyLimit:
              typeof args.dailyLimit === 'number' && Number.isFinite(args.dailyLimit)
                ? args.dailyLimit
                : null,
            ...scopeFields
          }
        )
        return { ok: true as const, entry: mapApiKeyToEntry(saved, args.service, args.scope) }
      } catch (err) {
        if (isNotFoundError(err)) {
          return { ok: false as const, reason: 'not-found' as const }
        }
        return {
          ok: false as const,
          reason: classifyVaultErrorReason(err),
          message: err instanceof Error ? err.message : String(err)
        }
      }
    },

    delete: async (args: { id: string }) => {
      try {
        const deleted = await transport.call<boolean>('vault.apikey.delete', { id: args.id })
        return deleted
          ? { ok: true as const }
          : { ok: false as const, reason: 'not-found' as const }
      } catch (err) {
        return {
          ok: false as const,
          reason: isNotFoundError(err) ? ('not-found' as const) : ('unavailable' as const)
        }
      }
    },

    reveal: async (args: { id: string }) => {
      try {
        const res = await transport.call<{ value?: string; note?: string }>(
          'vault.apikey.reveal',
          { id: args.id }
        )
        if (res && typeof res.value === 'string' && res.value.length > 0) {
          return { ok: true as const, value: res.value, note: res.note ?? '' }
        }
        return { ok: false as const, reason: 'not-found' as const }
      } catch (err) {
        return {
          ok: false as const,
          reason: isNotFoundError(err) ? ('not-found' as const) : ('unavailable' as const)
        }
      }
    },

    copy: async (args: { id: string }) => {
      try {
        const res = await transport.call<{ value?: string }>('vault.apikey.reveal', {
          id: args.id
        })
        if (!res || typeof res.value !== 'string' || !res.value.length) {
          return { ok: false as const, reason: 'not-found' as const }
        }
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(res.value)
          return { ok: true as const }
        }
        return { ok: false as const, reason: 'unavailable' as const }
      } catch (err) {
        return {
          ok: false as const,
          reason: isNotFoundError(err) ? ('not-found' as const) : ('unavailable' as const)
        }
      }
    },

    listAudit: async (args: { entryId?: string } = {}) => {
      try {
        const entries = await transport.call<AuditEntryRecord[]>('vault.audit.list', {
          limit: 100
        })
        const list = Array.isArray(entries) ? entries : []
        return list
          .filter((e) => e.kind === 'api-key')
          .filter((e) => !args.entryId || e.subject === args.entryId)
          .map((e) => ({
            at: e.timestampMs,
            entryId: args.entryId ?? null,
            keyName: e.subject,
            caller: { kind: 'local-cli' as const, id: e.action || null, verified: true },
            action: 'key-http' as const,
            approval: 'none' as const,
            useId: e.useId,
            result: e.detail ? `${e.status}: ${e.detail}` : e.status
          }))
      } catch {
        return null
      }
    }
  }
}
