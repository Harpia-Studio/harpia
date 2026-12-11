import type {
  AddApiKeyParams,
  AddCliProfileParams,
  ApiKeyMeta,
  AuditEntryRecord,
  CliAccessPolicy,
  CliProfileMeta,
  CliProvider,
  HarpiaTransport,
  ScopedSecretMeta,
  VaultStatusInfo
} from '@harpia/protocol'
import type { PreloadApi } from '../preload/api-types'
import type { ApiKeyAttach, ApiKeyEntry } from '../shared/api-keys/api-keys-types'
import type { ApiKeyHttpMethod } from '../shared/api-keys/api-key-use-limits'
import type { CliVaultEntry } from '../shared/cli-vault/cli-vault-types'
import type { ProjectSecretDeclaration } from '../shared/project/project-config-types'
import type { ProjectSecretBindingSummary } from '../shared/project/secrets/project-secret-types'
import type {
  NestedRepoScanResult,
  ProjectGroup,
  ProjectGroupImportMode,
  ProjectGroupMutation,
  ProjectGroupUpdate
} from '../shared/project/groups/project-group-types'
import type { ProjectCreateArgs, ProjectUpdateArgs } from '../shared/project/project-types'
import type { TaskFolderMemberCheckout } from '../shared/project/task-folder/task-folder-types'
import type { FolderWorkspacePathStatusRequest } from '../shared/folder-workspaces/folder-workspace-path-status'
import type { SparsePreset } from '../shared/worktree/create-types'
import { createWebPreloadApi } from '../renderer/src/web/web-preload-api'
import { withFallback } from '../renderer/src/web/preload-api/web-fallback-api'
import { webRuntimeState } from '../renderer/src/web/runtime/client/web-runtime-session'
import type { StoredWebRuntimeEnvironment } from '../renderer/src/web/pairing/web-runtime-environment'
import { uiHostZoomFactorFromLevel } from '../shared/app-lifecycle/windows/ui-zoom-level'
import {
  ONBOARDING_FLOW_VERSION,
  getDefaultOnboardingState
} from '../shared/onboarding/onboarding-defaults'
import {
  DEFAULT_LOCAL_ORCA_PROFILE_ID,
  createDefaultLocalOrcaProfile,
  type OrcaProfileSummary
} from '../shared/orca-profiles/orca-profiles'
import { HarpiaRuntimeClient } from './harpia-runtime-client'
import { mapScopedSecretMetaToBindingSummary } from './harpia-runtime-rpc-extended'

const HARPIA_LOCAL_ENV_ID = 'harpia-local'
const HARPIA_UI_STATE_STORAGE_KEY = 'harpia.ui.state'
const SHIELD_CONFIG_SETTINGS_KEY = 'vault.shield.config'
const GLOBAL_ENV_VARS_SETTINGS_KEY = 'vault.global.envVars'
const GLOBAL_DECLARATIONS_SETTINGS_KEY = 'vault.global.declarations'

function mapRustProfileToSummary(raw: Record<string, unknown>): OrcaProfileSummary {
  const id = String(raw.id ?? DEFAULT_LOCAL_ORCA_PROFILE_ID)
  const name = String(raw.name ?? id)
  const createdAt = Number(raw.createdAtMs ?? raw.createdAt ?? Date.now())
  const initials =
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || 'P'
  return {
    id,
    name,
    avatar: { kind: 'initials', initials, color: 'neutral' },
    kind: 'local',
    createdAt,
    updatedAt: createdAt,
    lastOpenedAt: createdAt
  }
}

function readSingleUiStateCache(): Record<string, unknown> {
  try {
    const raw = window.localStorage?.getItem(HARPIA_UI_STATE_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function writeSingleUiStateCache(state: Record<string, unknown>): void {
  try {
    window.localStorage?.setItem(HARPIA_UI_STATE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage quota errors.
  }
}

export type NormalizedShieldConfig = {
  enabled: boolean
  softScrubEnabled: boolean
  isolatePid: boolean
  disabledHomeSubpaths: string[]
  fileRules: unknown[]
}

export type NormalizedShieldStatus = {
  available: boolean
  enabled: boolean
  backend: string
  platform: string
  pidIsolation: boolean
  hiddenPaths: string[]
  detail: string
  homePathOptions: unknown[]
  config: NormalizedShieldConfig
}

export function mapCliProfileMetaToEntry(item: CliProfileMeta): CliVaultEntry {
  const updatedAt = typeof item.updatedAtMs === 'number' ? item.updatedAtMs : Date.now()
  return {
    id: item.id,
    name: item.name,
    provider: item.provider,
    accountLabel: item.executable || item.name,
    defaultArgs: [],
    accessMode: item.policy,
    dailyLimit: item.dailyLimit > 0 ? item.dailyLimit : null,
    usage: null,
    fileNames: Array.isArray(item.envKeys) ? item.envKeys.map(String) : [],
    createdAt: updatedAt,
    updatedAt,
    lastUsedAt: null
  }
}

export function mapApiKeyMetaToEntry(item: ApiKeyMeta, serviceOverride?: string): ApiKeyEntry {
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
  return {
    id: item.id,
    name: item.name,
    service: serviceOverride?.trim() || item.name,
    allowedHosts: Array.isArray(item.allowedHosts) ? item.allowedHosts.map(String) : [],
    attach,
    envAllowed: Boolean(item.envVar),
    envName: item.envVar || item.name,
    agentAccess: { mode: 'ask' },
    allowedMethods,
    dailyLimit: item.dailyLimit > 0 ? item.dailyLimit : null,
    createdAt: updatedAt,
    updatedAt,
    lastUsedAt: null,
    usage: null
  }
}

export function buildFailClosedShieldStatus(detail: string): NormalizedShieldStatus {
  return {
    available: false,
    enabled: false,
    backend: 'unavailable',
    platform: 'unknown',
    pidIsolation: false,
    hiddenPaths: [],
    detail,
    homePathOptions: [],
    config: {
      enabled: false,
      softScrubEnabled: true,
      isolatePid: false,
      disabledHomeSubpaths: [],
      fileRules: []
    }
  }
}

export function normalizeShieldStatus(
  res: Record<string, unknown> | null | undefined,
  savedConfig?: Partial<NormalizedShieldConfig> | null
): NormalizedShieldStatus {
  if (!res || typeof res !== 'object') {
    return buildFailClosedShieldStatus('Unable to read OS sandbox status from Harpia runtime.')
  }
  const available = Boolean(res.available)
  const platform =
    typeof res.platform === 'string' && res.platform.trim() ? res.platform.trim() : 'unknown'
  const backend =
    typeof res.backend === 'string' && res.backend.trim() ? res.backend.trim() : 'unavailable'
  const rawEnabled =
    savedConfig && typeof savedConfig.enabled === 'boolean'
      ? savedConfig.enabled
      : Boolean(res.enabled)
  const enabled = available && rawEnabled
  const isolatePid =
    savedConfig && typeof savedConfig.isolatePid === 'boolean'
      ? savedConfig.isolatePid
      : Boolean(res.pidIsolation ?? false)
  const softScrubEnabled =
    savedConfig && typeof savedConfig.softScrubEnabled === 'boolean'
      ? savedConfig.softScrubEnabled
      : true
  const disabledHomeSubpaths = Array.isArray(savedConfig?.disabledHomeSubpaths)
    ? savedConfig.disabledHomeSubpaths.map(String)
    : []
  const fileRules = Array.isArray(savedConfig?.fileRules) ? savedConfig.fileRules : []
  const detail =
    typeof res.detail === 'string' && res.detail.trim()
      ? res.detail.trim()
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
    pidIsolation: isolatePid,
    hiddenPaths: Array.isArray(res.hiddenPaths) ? res.hiddenPaths.map(String) : [],
    detail,
    homePathOptions: Array.isArray(res.homePathOptions) ? res.homePathOptions : [],
    config: {
      enabled,
      softScrubEnabled,
      isolatePid,
      disabledHomeSubpaths,
      fileRules
    }
  }
}

function classifyVaultErrorReason(err: unknown): 'invalid' | 'duplicate' | 'unavailable' {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (msg.includes('duplicate') || msg.includes('already exists')) {
    return 'duplicate'
  }
  if (msg.includes('invalid') || msg.includes('required') || msg.includes('empty') || msg.includes('forbidden')) {
    return 'invalid'
  }
  return 'unavailable'
}

let installedTransport: HarpiaTransport | null = null
let installedRuntimeClient: HarpiaRuntimeClient | null = null

export function getActiveHarpiaTransport(): HarpiaTransport | null {
  return installedTransport
}

export function getActiveHarpiaRuntimeClient(): HarpiaRuntimeClient | null {
  return installedRuntimeClient
}

export type HarpiaRuntimeMode = 'desktop' | 'web'

export function resolveHarpiaRuntimeMode(
  transport?: Pick<HarpiaTransport, 'kind'>
): HarpiaRuntimeMode {
  const g = globalThis as {
    __HARPIA_RUNTIME_MODE__?: unknown
    __TAURI_INTERNALS__?: unknown
  }
  if (g.__HARPIA_RUNTIME_MODE__ === 'desktop') return 'desktop'
  if (g.__HARPIA_RUNTIME_MODE__ === 'web') return 'web'
  if ('__TAURI_INTERNALS__' in g && g.__TAURI_INTERNALS__ !== undefined) return 'desktop'
  if (transport?.kind === 'tauri') return 'desktop'
  return 'web'
}

export function installHarpiaStudioApi(transport: HarpiaTransport): void {
  if (installedTransport === transport && window.api) {
    return
  }
  installedTransport = transport

  const createdAt = Date.now()
  const localEnv: StoredWebRuntimeEnvironment = {
    id: HARPIA_LOCAL_ENV_ID,
    name: 'Harpia Studio',
    runtimeId: 'harpia-local-runtime',
    createdAt,
    updatedAt: createdAt,
    pairingRevision: createdAt,
    compatibleEnvironmentIds: [],
    endpoints: [
      {
        kind: 'direct',
        url: window.location.origin,
        priority: 0,
        publicKeyB64: ''
      }
    ],
    connections: [
      {
        kind: 'direct',
        url: window.location.origin,
        priority: 0
      }
    ]
  } as unknown as StoredWebRuntimeEnvironment

  const runtimeMode = resolveHarpiaRuntimeMode(transport)
  const runtimeWindow = window as unknown as {
    __HARPIA_RUNTIME_MODE__?: HarpiaRuntimeMode
    __ORCA_WEB_CLIENT__?: boolean
  }
  runtimeWindow.__HARPIA_RUNTIME_MODE__ = runtimeMode
  runtimeWindow.__ORCA_WEB_CLIENT__ = runtimeMode === 'web'

  // Bind the active environment & client to HarpiaTransport (Rust backend) before building window.api.
  const harpiaClient = new HarpiaRuntimeClient({
    transport,
    environmentId: HARPIA_LOCAL_ENV_ID,
    pairingRevision: createdAt
  })
  installedRuntimeClient = harpiaClient
  webRuntimeState.activeEnvironment = localEnv
  webRuntimeState.activeClient = harpiaClient as unknown as typeof webRuntimeState.activeClient
  webRuntimeState.activeClientEnvironmentId = HARPIA_LOCAL_ENV_ID

  // Build the raw web preload object (unwrapped), merge Harpia overrides cleanly, and apply ONE fallback wrapper.
  const baseApi = createWebPreloadApi() as unknown as Record<string, Record<string, unknown>>
  const patchNs = (ns: string, overrides: Record<string, unknown>): Record<string, unknown> => {
    const orig = baseApi[ns]
    if (!orig || (typeof orig !== 'object' && typeof orig !== 'function')) {
      return { ...overrides }
    }
    return new Proxy(overrides, {
      has(target, prop) {
        return Reflect.has(target, prop) || Reflect.has(orig, prop)
      },
      ownKeys(target) {
        return Array.from(new Set([...Reflect.ownKeys(orig), ...Reflect.ownKeys(target)]))
      },
      getOwnPropertyDescriptor(target, prop) {
        if (Reflect.has(target, prop)) {
          return Reflect.getOwnPropertyDescriptor(target, prop)
        }
        const origDesc = Reflect.getOwnPropertyDescriptor(orig, prop)
        return origDesc ? { ...origDesc, configurable: true } : undefined
      },
      get(target, prop) {
        if (typeof prop === 'string' && prop in target) {
          return target[prop]
        }
        if (Reflect.has(orig, prop)) {
          return Reflect.get(orig, prop, orig)
        }
        return undefined
      }
    })
  }
  const tauriInvoke = (cmd: string, args?: Record<string, unknown>): Promise<unknown> | null => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> }
      }
    ).__TAURI_INTERNALS__
    return internals?.invoke ? internals.invoke(cmd, args) : null
  }
  const applyHostZoomLevel = (level: number): void => {
    const baseSetZoom = (baseApi.ui as { setZoomLevel?: (l: number) => void } | undefined)?.setZoomLevel
    baseSetZoom?.(level)
    const factor = uiHostZoomFactorFromLevel(level)
    const res = tauriInvoke('harpia_window_set_zoom', { factor })
    if (res) {
      void res.catch(() => {})
    } else if (typeof document !== 'undefined') {
      document.documentElement.style.zoom = Math.abs(factor - 1) < 0.005 ? '' : String(factor)
    }
  }
  const maximizeListeners = new Set<(maximized: boolean) => void>()
  const popoutListeners = new Set<(open: boolean) => void>()
  let popoutWindow: Window | null = null
  let popoutOpen = false
  const setPopoutOpen = (next: boolean): void => {
    if (popoutOpen === next) return
    popoutOpen = next
    for (const fn of popoutListeners) {
      try {
        fn(next)
      } catch {
        // Ignore listener errors.
      }
    }
  }
  const readDesktopClipboardImage = async (): Promise<{
    base64: string
    mimeType: string
  } | null> => {
    const inv = tauriInvoke('harpia_clipboard_read_image')
    if (!inv) return null
    try {
      const res = (await inv) as { base64?: string; mimeType?: string } | null
      if (res && typeof res.base64 === 'string' && res.base64.length > 0) {
        return {
          base64: res.base64,
          mimeType: typeof res.mimeType === 'string' && res.mimeType ? res.mimeType : 'image/png'
        }
      }
    } catch {
      // Ignore native clipboard read failure.
    }
    return null
  }
  const profileApi = {
    list: async () => {
      try {
        const res = (await transport.call<{
          activeProfileId?: string
          profiles?: Array<Record<string, unknown>>
        }>('profile.list', {}))
        const rawProfiles = Array.isArray(res?.profiles) ? res.profiles : []
        const profiles =
          rawProfiles.length > 0
            ? rawProfiles.map(mapRustProfileToSummary)
            : [createDefaultLocalOrcaProfile(Date.now())]
        const activeProfileId =
          typeof res?.activeProfileId === 'string' && res.activeProfileId
            ? res.activeProfileId
            : profiles[0].id
        return {
          activeProfileId,
          profiles,
          multiProfileUi: true
        }
      } catch {
        return {
          activeProfileId: DEFAULT_LOCAL_ORCA_PROFILE_ID,
          profiles: [createDefaultLocalOrcaProfile(Date.now())],
          multiProfileUi: false
        }
      }
    },
    create: async (args?: { id?: string; name?: string }) => {
      const name = args?.name?.trim() || 'New Profile'
      const rawId =
        args?.id?.trim() ||
        name
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '') ||
        `profile-${Date.now()}`
      const created = (await transport.call<Record<string, unknown>>('profile.create', {
        id: rawId,
        name
      }))
      const listed = await profileApi.list()
      const profile =
        listed.profiles.find((entry) => entry.id === String(created?.id ?? rawId)) ??
        mapRustProfileToSummary(created ?? { id: rawId, name })
      return {
        activeProfileId: listed.activeProfileId,
        profiles: listed.profiles,
        profile
      }
    },
    switchProfile: async (args: { profileId?: string; id?: string }) => {
      const targetId = String(args?.profileId ?? args?.id ?? '').trim()
      if (!targetId) return { status: 'already-active' as const }
      const before = await profileApi.list()
      if (before.activeProfileId === targetId) {
        return { status: 'already-active' as const }
      }
      await transport.call('profile.switch', { id: targetId })
      await harpiaClient.call('profile.list', {}, { force: true }).catch(() => null)
      return { status: 'relaunching' as const }
    }
  }

  const patched: Record<string, unknown> = {
    ui: patchNs('ui', {
      get: async () => {
        const res = await harpiaClient.call('ui.get', {})
        const hostUi =
          res.ok && res.result && typeof res.result === 'object'
            ? ((res.result as { ui?: Record<string, unknown> }).ui ?? {})
            : {}
        const merged = {
          ...readSingleUiStateCache(),
          ...hostUi
        }
        writeSingleUiStateCache(merged)
        return merged
      },
      set: async (updates: Record<string, unknown>) => {
        const next = { ...readSingleUiStateCache(), ...(updates ?? {}) }
        writeSingleUiStateCache(next)
        await harpiaClient.call('ui.set', updates ?? {})
      },
      setWithAck: async (updates: Record<string, unknown>) => {
        const next = { ...readSingleUiStateCache(), ...(updates ?? {}) }
        writeSingleUiStateCache(next)
        const res = await harpiaClient.call('ui.set', updates ?? {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to persist UI state')
        }
      },
      onStateChanged: (cb: (payload: Record<string, unknown>) => void) =>
        harpiaClient.onUiStateChanged(cb),
      clipboardHasImage: async () => {
        const desktopImg = await readDesktopClipboardImage()
        if (desktopImg) return true
        const baseFn = (baseApi.ui as { clipboardHasImage?: () => Promise<boolean | null> })
          ?.clipboardHasImage
        return baseFn ? baseFn() : false
      },
      readClipboardImageThumbnail: async () => {
        const desktopImg = await readDesktopClipboardImage()
        if (desktopImg) {
          return {
            dataUrl: `data:${desktopImg.mimeType};base64,${desktopImg.base64}`,
            width: 0,
            height: 0
          }
        }
        const baseFn = (baseApi.ui as { readClipboardImageThumbnail?: () => Promise<unknown> })
          ?.readClipboardImageThumbnail
        return baseFn ? baseFn() : null
      },
      setZoomLevel: (level: number) => {
        applyHostZoomLevel(level)
      },
      minimize: () => {
        void tauriInvoke('harpia_window_minimize')?.catch(() => {})
      },
      maximize: () => {
        const res = tauriInvoke('harpia_window_toggle_maximize')
        if (res) {
          void res
            .then((max) => {
              const boolVal = Boolean(max)
              for (const fn of maximizeListeners) fn(boolVal)
            })
            .catch(() => {})
        }
      },
      requestClose: () => {
        void tauriInvoke('harpia_window_close')?.catch(() => {})
      },
      isMaximized: async () => {
        const res = tauriInvoke('harpia_window_is_maximized')
        if (!res) return false
        return Boolean(await res.catch(() => false))
      },
      onMaximizeChanged: (cb: (maximized: boolean) => void) => {
        maximizeListeners.add(cb)
        return () => {
          maximizeListeners.delete(cb)
        }
      }
    }),
    clipboard: {
      readImage: async () => {
        const desktopImg = await readDesktopClipboardImage()
        if (desktopImg) return desktopImg
        if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function') {
          try {
            const items = await navigator.clipboard.read()
            for (const item of items) {
              const imgType = item.types.find((t) => t.startsWith('image/'))
              if (imgType) {
                const blob = await item.getType(imgType)
                const buf = new Uint8Array(await blob.arrayBuffer())
                let bin = ''
                for (let i = 0; i < buf.length; i += 1) {
                  bin += String.fromCharCode(buf[i])
                }
                return { base64: btoa(bin), mimeType: imgType }
              }
            }
          } catch {
            // Browser clipboard permission unavailable.
          }
        }
        return null
      }
    },
    app: patchNs('app', {
      getAppName: () => Promise.resolve('Harpia Studio'),
      getVersion: () => Promise.resolve('0.1.0'),
      quit: async () => {
        const inv = tauriInvoke('harpia_app_quit')
        if (inv) {
          await inv
        }
      }
    }),
    onboarding: patchNs('onboarding', {
      get: () => {
        const base = getDefaultOnboardingState()
        return Promise.resolve({
          ...base,
          flowVersion: ONBOARDING_FLOW_VERSION,
          closedAt: Date.now(),
          outcome: 'dismissed' as const,
          checklist: {
            ...base.checklist,
            dismissed: true
          }
        })
      }
    }),
    orcaProfiles: patchNs('orcaProfiles', {
      list: () => profileApi.list(),
      createLocal: (args?: { name?: string }) => profileApi.create(args),
      switchProfile: (args: { profileId: string }) => profileApi.switchProfile(args)
    }),
    profiles: {
      list: () => profileApi.list(),
      create: (args?: { id?: string; name?: string }) => profileApi.create(args),
      switch: (args: { id?: string; profileId?: string }) => profileApi.switchProfile(args)
    },
    fs: patchNs('fs', {
      onFsChanged: (
        cb: (payload: {
          worktreePath: string
          events: Array<{
            kind: 'create' | 'update' | 'delete' | 'rename' | 'overflow'
            absolutePath: string
          }>
        }) => void
      ) =>
        harpiaClient.onFsChanged((rawPayload) => {
          const mapped = harpiaClient.mapFsChangedPayload(rawPayload)
          if (mapped) cb(mapped)
        })
    }),
    shell: patchNs('shell', {
      openPath: async (path: string) => {
        const inv = tauriInvoke('harpia_open_path', { path })
        if (inv) {
          const res = (await inv) as { ok?: boolean; error?: string } | null
          if (res?.ok === false) {
            throw new Error(res.error ?? `Failed to open path: ${path}`)
          }
          return
        }
        window.open?.(path, '_blank', 'noopener,noreferrer')
      },
      openUrl: async (url: string) => {
        const inv = tauriInvoke('harpia_open_url', { url })
        if (inv) {
          const res = (await inv) as { ok?: boolean; error?: string } | null
          if (res?.ok === false) {
            throw new Error(res.error ?? `Failed to open URL: ${url}`)
          }
          return
        }
        window.open?.(url, '_blank', 'noopener,noreferrer')
      },
      openFileUri: async (uri: string) => {
        const inv = tauriInvoke('harpia_open_path', {
          path: uri.startsWith('file://') ? decodeURIComponent(uri.slice(7)) : uri
        })
        if (inv) {
          const res = (await inv) as { ok?: boolean } | null
          return res?.ok === false ? ('failed' as const) : ('opened' as const)
        }
        window.open?.(uri, '_blank', 'noopener,noreferrer')
        return 'opened' as const
      },
      openInFileManager: async (path: string) => {
        const inv = tauriInvoke('harpia_open_in_file_manager', { path })
        if (inv) {
          const res = (await inv) as { ok?: boolean } | null
          return res?.ok === false
            ? ({ ok: false, reason: 'launch-failed' } as const)
            : ({ ok: true } as const)
        }
        return { ok: false, reason: 'remote-runtime-unsupported' } as const
      },
      openInExternalEditor: async (
        request:
          | string
          | {
              path: string
              command?: string
              builtInEditorId?: string
              openInApplicationId?: string
            }
      ) => {
        const targetPath = typeof request === 'string' ? request : String(request?.path ?? '')
        const editor =
          typeof request === 'object' && request
            ? (request.command ?? request.builtInEditorId ?? request.openInApplicationId)
            : undefined
        const inv = tauriInvoke('harpia_open_in_external_editor', {
          path: targetPath,
          ...(editor ? { editor } : {})
        })
        if (inv) {
          const res = (await inv) as { ok?: boolean } | null
          return res?.ok === false
            ? ({ ok: false, reason: 'launch-failed' } as const)
            : ({ ok: true } as const)
        }
        return { ok: false, reason: 'remote-editor-unsupported' } as const
      },
      pickFolder: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_folder', {
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return typeof res === 'string' && res ? res : null
        }
        return null
      },
      pickDirectory: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_folder', {
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return typeof res === 'string' && res ? res : null
        }
        return null
      },
      pickImage: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_file', {
          multiple: false,
          extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'],
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return Array.isArray(res) && typeof res[0] === 'string' ? res[0] : null
        }
        return null
      },
      pickAttachment: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_file', {
          multiple: false,
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return Array.isArray(res) && typeof res[0] === 'string' ? res[0] : null
        }
        return null
      },
      pickAttachments: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_file', {
          multiple: true,
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return Array.isArray(res) ? res.filter((x): x is string => typeof x === 'string') : []
        }
        const basePick = (baseApi.shell as { pickAttachments?: () => Promise<string[]> })
          ?.pickAttachments
        return basePick ? basePick() : []
      }
    }),
    repos: patchNs('repos', {
      pickFolder: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_folder', {
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return typeof res === 'string' && res ? res : null
        }
        return null
      },
      pickFolders: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_folder', {
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return typeof res === 'string' && res ? [res] : []
        }
        return []
      },
      pickDirectory: async (args?: { defaultPath?: string }) => {
        const inv = tauriInvoke('harpia_pick_folder', {
          ...(args?.defaultPath ? { defaultPath: args.defaultPath } : {})
        })
        if (inv) {
          const res = await inv
          return typeof res === 'string' && res ? res : null
        }
        return null
      }
    }),
    notifications: patchNs('notifications', {
      show: async (args: { title: string; body?: string }) => {
        const title = String(args?.title ?? 'Harpia Studio')
        const body = String(args?.body ?? '')
        const inv = tauriInvoke('harpia_send_notification', { title, body })
        if (inv) {
          const res = (await inv) as { ok?: boolean; error?: string } | null
          return res?.ok === false
            ? { ok: false as const, error: res.error ?? 'Notification failed' }
            : { ok: true as const }
        }
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(title, { body })
          return { ok: true as const }
        }
        return { ok: false as const, error: 'Notifications unavailable' }
      },
      dispatch: async (args: { title?: string; body?: string }) => {
        const title = String(args?.title ?? 'Harpia Studio')
        const body = String(args?.body ?? '')
        const inv = tauriInvoke('harpia_send_notification', { title, body })
        if (inv) {
          const res = (await inv) as { ok?: boolean; error?: string } | null
          return res?.ok === false
            ? { delivered: false, reason: res.error ?? 'failed' }
            : { delivered: true }
        }
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(title, { body })
          return { delivered: true }
        }
        return { delivered: false, reason: 'not-supported' }
      },
      getPermissionStatus: async () => {
        if (runtimeMode === 'desktop') {
          return { supported: true, platform: 'linux' as const, requested: true }
        }
        const supported = typeof Notification !== 'undefined'
        return {
          supported,
          platform: 'linux' as const,
          requested: supported && Notification.permission !== 'default'
        }
      }
    }),
    dashboard: patchNs('dashboard', {
      openPopout: async () => {
        if (popoutWindow && !popoutWindow.closed) {
          popoutWindow.focus()
          return
        }
        const popoutUrl = `${window.location.origin}/popout.html`
        if (typeof window.open === 'function') {
          const opened = window.open(
            popoutUrl,
            'harpia-dashboard-popout',
            'popup,width=960,height=720'
          )
          if (opened) {
            popoutWindow = opened
            setPopoutOpen(true)
            return
          }
        }
        const inv = tauriInvoke('harpia_open_url', { url: popoutUrl })
        if (inv) {
          await inv
          setPopoutOpen(true)
        }
      },
      getPopoutOpen: async () => Boolean(popoutOpen && (!popoutWindow || !popoutWindow.closed)),
      onPopoutOpenChanged: (cb: (open: boolean) => void) => {
        popoutListeners.add(cb)
        return () => {
          popoutListeners.delete(cb)
        }
      }
    }),
    workspacePorts: patchNs('workspacePorts', {
      scan: async (args?: Record<string, unknown>) => {
        const res = await harpiaClient.call('workspacePorts.scan', args ?? {})
        if (res.ok && res.result) {
          return res.result
        }
        return {
          platform: 'unknown' as const,
          scannedAt: Date.now(),
          ports: []
        }
      }
    }),
    session: patchNs('session', {
      patchEntries: undefined,
      patch: async (patch: unknown, hostId?: string) => {
        const basePatch = (
          baseApi.session as { patch?: (p: unknown, h?: string) => Promise<unknown> }
        )?.patch
        if (basePatch) {
          await basePatch(patch, hostId)
        }
        return { status: 'ok' as const }
      }
    }),
    folderWorkspaces: patchNs('folderWorkspaces', {
      list: async () => harpiaClient.listFolderWorkspaces(),
      get: async (args: { folderWorkspaceId: string }) => harpiaClient.getFolderWorkspace(args),
      getPathStatus: async (args: FolderWorkspacePathStatusRequest) =>
        harpiaClient.getFolderWorkspacePathStatus(args),
      create: async (args: Record<string, unknown>) => harpiaClient.createFolderWorkspace(args),
      update: async (args: { folderWorkspaceId: string; updates: Record<string, unknown> }) =>
        harpiaClient.updateFolderWorkspace(args),
      delete: async (args: { folderWorkspaceId: string }) =>
        harpiaClient.deleteFolderWorkspace(args),
      addRepo: async (args: { folderWorkspaceId: string; repoId: string }) =>
        harpiaClient.addRepoToFolderWorkspace(args),
      removeRepo: async (args: { folderWorkspaceId: string; repoId: string }) =>
        harpiaClient.removeRepoFromFolderWorkspace(args),
      onCreateProgress: () => () => {}
    }),
    sparsePresets: patchNs('sparsePresets', {
      list: async (args: { repoId: string }) => {
        const res = await harpiaClient.call<{ presets: SparsePreset[] }>(
          'repo.sparsePresets',
          args
        )
        return res.ok && Array.isArray(res.result?.presets) ? res.result.presets : []
      },
      save: async (args: { repoId: string; id?: string; name: string; directories: string[] }) => {
        const res = await harpiaClient.call<{ preset: SparsePreset }>(
          'repo.saveSparsePreset',
          args
        )
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to save sparse preset')
        }
        return res.result.preset
      },
      remove: async (args: { repoId: string; presetId: string }) => {
        const res = await harpiaClient.call('repo.removeSparsePreset', args)
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to remove sparse preset')
        }
      },
      onChanged: () => () => {}
    }),
    projects: patchNs('projects', {
      list: async () => harpiaClient.listProjects(),
      listHostSetups: async () => harpiaClient.listProjectHostSetups(),
      create: async (args: ProjectCreateArgs) => harpiaClient.createProject(args),
      update: async (args: ProjectUpdateArgs) => harpiaClient.updateProject(args),
      deleteStandalone: async (args: { projectId: string }) =>
        harpiaClient.deleteStandaloneProject(args),
      probeMemberPath: async (args: { path: string }) => harpiaClient.probeMemberPath(args),
      getMultiRepoStatus: async (args: {
        worktreeId?: string
        workspaceRoot: string
        explicitMembers?: TaskFolderMemberCheckout[]
        discoverNested?: boolean
        maxDepth?: number
        ignoreRelativePaths?: string[]
      }) => harpiaClient.getMultiRepoStatus(args),
      commitCompanionMember: async (args: {
        worktreeId: string
        memberRootPath: string
        message: string
        stageAllIfIndexEmpty?: boolean
      }) => harpiaClient.commitCompanionMember(args),
      pushCompanionMember: async (args: { worktreeId: string; memberRootPath: string }) =>
        harpiaClient.pushCompanionMember(args),
      getCompanionFileDiff: async (args: {
        worktreeId: string
        memberRootPath: string
        filePath: string
        untracked?: boolean
      }) => harpiaClient.getCompanionFileDiff(args),
      listSecretBindings: async ({ projectId }: { projectId: string }) => {
        const res = await harpiaClient.call<{ bindings: ProjectSecretBindingSummary[] }>(
          'project.listSecretBindings',
          { projectId }
        )
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to list project secret bindings')
        }
        return Array.isArray(res.result?.bindings) ? res.result.bindings : []
      },
      setSecretBinding: async (args: Record<string, unknown>) => {
        const res = await harpiaClient.call<{ binding: ProjectSecretBindingSummary }>(
          'project.setSecretBinding',
          args
        )
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to save project secret binding')
        }
        if (!res.result?.binding) {
          throw new Error('Vault did not return a saved secret binding summary')
        }
        return res.result.binding
      },
      deleteSecretBinding: async (args: { projectId: string; name: string }) => {
        const res = await harpiaClient.call<{ deleted: boolean }>(
          'project.deleteSecretBinding',
          args
        )
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to delete project secret binding')
        }
        return Boolean(res.result?.deleted)
      },
      checkSecretsReadiness: async (args: {
        projectId: string
        declarations: ProjectSecretDeclaration[]
      }) => {
        const [bindingsRes, status] = await Promise.all([
          harpiaClient.call<{ bindings: ProjectSecretBindingSummary[] }>(
            'project.listSecretBindings',
            { projectId: args.projectId }
          ),
          transport.call<VaultStatusInfo>('vault.status', {}).catch(() => null)
        ])
        if (!bindingsRes.ok) {
          throw new Error(bindingsRes.error?.message ?? 'Failed to check project secrets readiness')
        }
        const byName = new Map(
          (bindingsRes.result?.bindings ?? []).map((b) => [b.name, b] as const)
        )
        const entries = (args.declarations ?? []).map((decl) => {
          const key = decl.pathScope ? `${decl.pathScope}::${decl.name}` : decl.name
          const found = byName.get(key) ?? byName.get(decl.name)
          return {
            name: decl.name,
            required: Boolean(decl.required),
            status: found ? ('resolved' as const) : ('missing-binding' as const),
            ...(found ? { providerKind: found.kind } : {})
          }
        })
        const ready = entries.every((e) => !e.required || e.status === 'resolved')
        return {
          ready,
          entries,
          protectionGap: status?.protectionGap ?? null
        }
      }
    }),
    projectGroups: patchNs('projectGroups', {
      list: async () => harpiaClient.listProjectGroups(),
      create: async (args: {
        name: string
        parentPath?: string | null
        connectionId?: string | null
        parentGroupId?: string | null
        createdFrom?: ProjectGroup['createdFrom']
      }) => harpiaClient.createProjectGroup(args),
      update: async (args: { groupId: string; updates: ProjectGroupUpdate }) =>
        harpiaClient.updateProjectGroup(args),
      updateMany: async (args: { mutations: readonly ProjectGroupMutation[] }) =>
        harpiaClient.updateManyProjectGroups(args),
      delete: async (args: { groupId: string }) => harpiaClient.deleteProjectGroup(args),
      upgradeToMultiRepoProject: async (args: { groupId: string }) =>
        harpiaClient.upgradeProjectGroupToMultiRepoProject(args),
      moveProject: async (args: {
        projectId: string
        groupId: string | null
        order?: number
        hostId?: string
      }) => harpiaClient.moveProjectToGroup(args),
      scanNested: async (args: {
        path: string
        connectionId?: string
        scanId?: string
        options?: Record<string, unknown>
      }) => harpiaClient.scanNestedRepos(args),
      cancelNestedScan: async (args: { scanId: string }) =>
        harpiaClient.cancelNestedScan(args.scanId),
      onNestedScanProgress: (
        callback: (data: { scanId: string; scan: NestedRepoScanResult }) => void
      ) => harpiaClient.onNestedScanProgress(callback),
      importNested: async (args: {
        parentPath: string
        groupName: string
        projectPaths: string[]
        connectionId?: string
        scanId?: string
        mode: ProjectGroupImportMode
      }) => harpiaClient.importNestedRepos(args),
      checkHooks: async (args: { groupId: string; background?: boolean }) =>
        harpiaClient.checkProjectGroupHooks(args)
    }),
    worktrees: patchNs('worktrees', {
      list: async ({ repoId }: { repoId: string }) => {
        const detected = await (
          baseApi.worktrees as { listDetected?: (a: { repoId: string }) => Promise<{ worktrees: unknown[] }> }
        )?.listDetected?.({ repoId })
        return detected?.worktrees ?? []
      },
      listDeleted: async () => {
        const res = await harpiaClient.call<{ worktrees?: unknown[] }>('worktree.listDeleted', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to list deleted workspaces')
        }
        return Array.isArray(res.result?.worktrees) ? res.result.worktrees : []
      },
      restoreDeleted: async (args: { workspaceId?: string; id?: string; worktreeId?: string }) => {
        const res = await harpiaClient.call('worktree.restoreDeleted', args ?? {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to restore deleted workspace')
        }
        return res.result
      },
      purgeDeleted: async (args: { workspaceId?: string; id?: string; worktreeId?: string }) => {
        const res = await harpiaClient.call('worktree.purgeDeleted', args ?? {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to purge deleted workspace')
        }
        return res.result
      },
      purgeAllDeleted: async () => {
        const res = await harpiaClient.call('worktree.purgeAllDeleted', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to purge all deleted workspaces')
        }
        return res.result
      },
      setDeletedRetention: async (args: { limit: number } | number) => {
        const payload = typeof args === 'number' ? { limit: args } : args
        const res = await harpiaClient.call('worktree.setDeletedRetention', payload)
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to set deleted workspace retention')
        }
        return res.result
      }
    }),
    settings: (() => {
      let cachedExplicitSurface: boolean | null = null
      let cachedExplicitTheme: boolean | null = null
      const readExplicitSurface = (): boolean => {
        if (cachedExplicitSurface === null) {
          try {
            cachedExplicitSurface = localStorage.getItem('harpia.agentDefaultSurface.explicit') === '1'
          } catch {
            cachedExplicitSurface = false
          }
        }
        return cachedExplicitSurface
      }
      const readExplicitTheme = (): boolean => {
        if (cachedExplicitTheme === null) {
          try {
            cachedExplicitTheme = localStorage.getItem('harpia.theme.explicit') === '1'
          } catch {
            cachedExplicitTheme = false
          }
        }
        return cachedExplicitTheme
      }
      return patchNs('settings', {
        get: async () => {
          const base = (await (baseApi.settings as { get?: () => Promise<Record<string, unknown>> })?.get?.()) ?? {}
          const hasExplicitSurface = readExplicitSurface()
          const hasExplicitTheme = readExplicitTheme()
          return {
            ...base,
            theme: hasExplicitTheme ? (base.theme ?? 'dark') : 'dark',
            agentDefaultSurface: hasExplicitSurface ? base.agentDefaultSurface : 'chat',
            nativeChatProviders: {
              claude: true,
              codex: true,
              copilot: true,
              antigravity: true,
              gemini: true,
              ...((base.nativeChatProviders as Record<string, boolean> | undefined) ?? {})
            }
          }
        },
        set: async (patch: Record<string, unknown>) => {
          if (patch && 'agentDefaultSurface' in patch) {
            cachedExplicitSurface = true
            try {
              localStorage.setItem('harpia.agentDefaultSurface.explicit', '1')
            } catch {
              // ignore storage errors
            }
          }
          if (patch && 'theme' in patch) {
            cachedExplicitTheme = true
            try {
              localStorage.setItem('harpia.theme.explicit', '1')
            } catch {
              // ignore storage errors
            }
          }
          const baseSet = (baseApi.settings as { set?: (p: Record<string, unknown>) => Promise<unknown> })?.set
          if (baseSet) {
            // baseApi.settings.set already persists each key through HarpiaRuntimeClient -> transport.
            return await baseSet(patch)
          }
          await Promise.all(
            Object.entries(patch ?? {}).map(([key, value]) =>
              transport.call('settings.set', { key, value }).catch(() => {})
            )
          )
          return patch
        },
        getAgentLaunch: async () => {
          const res = await harpiaClient.call('settings.getAgentLaunch', {})
          if (!res.ok) {
            throw new Error(res.error?.message ?? 'Failed to read agent launch settings')
          }
          const result = res.result as { settings?: Record<string, unknown> }
          return result?.settings ?? result
        },
        mutateAgentLaunch: async (patch: Record<string, unknown>) => {
          const res = await harpiaClient.call('settings.mutateAgentLaunch', patch)
          if (!res.ok) {
            throw new Error(res.error?.message ?? 'Failed to update agent launch settings')
          }
          const result = res.result as { settings?: Record<string, unknown> }
          return result?.settings ?? result
        },
        onChanged: (listener: (updates: Record<string, unknown>) => void) => {
          const baseOnChanged = (
            baseApi.settings as { onChanged?: (fn: (u: Record<string, unknown>) => void) => () => void }
          )?.onChanged
          const unsubBase = baseOnChanged ? baseOnChanged(listener) : () => {}
          const unsubPush = harpiaClient.onSettingsChanged((payload) => {
            if (typeof payload.key === 'string') {
              listener({ [payload.key]: payload.value })
            } else {
              listener(payload)
            }
          })
          return () => {
            unsubBase()
            unsubPush()
          }
        }
      })
    })(),
    skills: patchNs('skills', {
      bundledPlan: async (request: Record<string, unknown> = {}) => {
        const res = (await harpiaClient.call('skills.planBundledOrca', request)) as {
          ok?: boolean
          result?: unknown
          error?: { message?: string }
        }
        if (res?.ok === false) {
          throw new Error(res.error?.message ?? 'Failed to plan Harpia skills')
        }
        return res?.result
      },
      bundledExecute: async (payload: Record<string, unknown> = {}) => {
        const res = (await harpiaClient.call('skills.executeBundledOrca', payload)) as {
          ok?: boolean
          result?: unknown
          error?: { message?: string }
        }
        if (res?.ok === false) {
          throw new Error(res.error?.message ?? 'Failed to install Harpia skills')
        }
        return res?.result
      },
      bundledAutoUpdate: async (request: Record<string, unknown> = {}) => {
        const res = (await harpiaClient.call('skills.autoUpdateBundledOrca', request)) as {
          ok?: boolean
          result?: unknown
        }
        return res?.result ?? { updated: [] }
      }
    }),
    cliVault: (() => {
      const readSettingsEntries = async (): Promise<Record<string, unknown>> => {
        const raw = await transport
          .call<{ entries?: Record<string, unknown> } | Record<string, unknown>>('settings.get', {})
          .catch(() => ({}))
        if (raw && typeof raw === 'object' && 'entries' in raw && raw.entries && typeof raw.entries === 'object') {
          return raw.entries as Record<string, unknown>
        }
        return (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      }

      const fetchShieldStatus = async (
        overrideConfig?: Partial<NormalizedShieldConfig> | null
      ): Promise<NormalizedShieldStatus> => {
        try {
          const [sandboxRes, settingsEntries] = await Promise.all([
            transport.call<Record<string, unknown>>('vault.sandbox.status', {}),
            overrideConfig ? Promise.resolve({}) : readSettingsEntries()
          ])
          const savedConfig =
            overrideConfig ??
            (settingsEntries[SHIELD_CONFIG_SETTINGS_KEY] &&
            typeof settingsEntries[SHIELD_CONFIG_SETTINGS_KEY] === 'object'
              ? (settingsEntries[SHIELD_CONFIG_SETTINGS_KEY] as Partial<NormalizedShieldConfig>)
              : null)
          return normalizeShieldStatus(sandboxRes, savedConfig)
        } catch (err) {
          return buildFailClosedShieldStatus(
            err instanceof Error ? err.message : 'Unable to query OS sandbox status'
          )
        }
      }

      const addOrImportCliProfile = async (args: {
        name: string
        provider: CliProvider
        executable?: string | null
        accessMode?: CliAccessPolicy
        dailyLimit?: number | null
        customConfig?: { binary?: string }
        envSecrets?: Record<string, string> | null
      }) => {
        try {
          const params: AddCliProfileParams = {
            name: String(args?.name ?? '').trim(),
            provider: args.provider,
            executable: args.customConfig?.binary?.trim() || args.executable?.trim() || null,
            policy: args.accessMode ?? 'ask',
            dailyLimit:
              typeof args.dailyLimit === 'number' && Number.isFinite(args.dailyLimit)
                ? args.dailyLimit
                : null,
            envSecrets: args.envSecrets ?? null
          }
          const saved = await transport.call<CliProfileMeta>('vault.cli.add', params)
          return { ok: true as const, entry: mapCliProfileMetaToEntry(saved) }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return { ok: false as const, reason: classifyVaultErrorReason(err), message }
        }
      }

      const getGlobalSecrets = async () => {
        const [secrets, settingsEntries] = await Promise.all([
          transport.call<ScopedSecretMeta[]>('vault.secret.list', { projectId: null }),
          readSettingsEntries()
        ])
        const globalMeta = (Array.isArray(secrets) ? secrets : []).filter(
          (item) => item.scope === 'global'
        )
        const bindings = globalMeta.map(mapScopedSecretMetaToBindingSummary)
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
      }

      const setGlobalSecretBinding = async (args: { name: string; literalValue: string }) => {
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
        return mapScopedSecretMetaToBindingSummary(saved)
      }

      const deleteGlobalSecretBinding = async (args: { name: string }) => {
        const list = await transport.call<ScopedSecretMeta[]>('vault.secret.list', {
          projectId: null
        })
        const match = (Array.isArray(list) ? list : []).find(
          (item) => item.scope === 'global' && item.name === args.name.trim()
        )
        if (!match) {
          return false
        }
        const deleted = await transport.call<boolean>('vault.secret.delete', { id: match.id })
        return Boolean(deleted)
      }

      return patchNs('cliVault', {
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
        listPendingApprovals: async () => {
          const items = await transport
            .call<Array<Record<string, unknown>>>('control.approval.list', { pendingOnly: true })
            .catch(() => [] as Array<Record<string, unknown>>)
          return Array.isArray(items) ? items : []
        },
        list: async () => {
          try {
            const res = await transport.call<
              CliProfileMeta[] | { profiles?: CliProfileMeta[] }
            >('vault.cli.list', {})
            const raw = Array.isArray(res) ? res : (res?.profiles ?? [])
            return { ok: true as const, value: raw.map(mapCliProfileMetaToEntry) }
          } catch (err) {
            return {
              ok: false as const,
              reason: 'unavailable' as const,
              message: err instanceof Error ? err.message : String(err)
            }
          }
        },
        add: addOrImportCliProfile,
        importFromHost: addOrImportCliProfile,
        update: async (args: {
          id: string
          name: string
          accessMode: CliAccessPolicy
          dailyLimit: number | null
          customConfig?: { binary?: string }
        }) => {
          try {
            const list = await transport.call<CliProfileMeta[]>('vault.cli.list', {})
            const existing = (Array.isArray(list) ? list : []).find((p) => p.id === args.id)
            if (!existing) {
              return { ok: false as const, reason: 'not-found' as const }
            }
            const params: AddCliProfileParams = {
              name: args.name.trim() || existing.name,
              provider: existing.provider,
              executable: args.customConfig?.binary?.trim() || existing.executable || null,
              policy: args.accessMode,
              dailyLimit: args.dailyLimit === null ? 0 : args.dailyLimit,
              envSecrets: null
            }
            const saved = await transport.call<CliProfileMeta>('vault.cli.add', params)
            return { ok: true as const, entry: mapCliProfileMetaToEntry(saved) }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            return { ok: false as const, reason: classifyVaultErrorReason(err), message }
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
                caller: { kind: 'cli' as const, label: e.action },
                action: 'cli-run' as const,
                approval: 'none' as const,
                useId: e.useId,
                result: e.detail ? `${e.status}: ${e.detail}` : e.status
              }))
          } catch {
            return null
          }
        },
        getShieldStatus: () => fetchShieldStatus(),
        setShieldEnabled: async ({ enabled }: { enabled: boolean }) => {
          const current = await fetchShieldStatus()
          const nextConfig: NormalizedShieldConfig = {
            ...current.config,
            enabled: Boolean(enabled)
          }
          await transport.call('settings.set', {
            key: SHIELD_CONFIG_SETTINGS_KEY,
            value: nextConfig
          })
          return fetchShieldStatus(nextConfig)
        },
        updateShieldConfig: async (patch: Partial<NormalizedShieldConfig>) => {
          const current = await fetchShieldStatus()
          const nextConfig: NormalizedShieldConfig = {
            enabled:
              typeof patch?.enabled === 'boolean' ? patch.enabled : current.config.enabled,
            softScrubEnabled:
              typeof patch?.softScrubEnabled === 'boolean'
                ? patch.softScrubEnabled
                : current.config.softScrubEnabled,
            isolatePid:
              typeof patch?.isolatePid === 'boolean'
                ? patch.isolatePid
                : current.config.isolatePid,
            disabledHomeSubpaths: Array.isArray(patch?.disabledHomeSubpaths)
              ? patch.disabledHomeSubpaths.map(String)
              : current.config.disabledHomeSubpaths,
            fileRules: Array.isArray(patch?.fileRules)
              ? patch.fileRules
              : current.config.fileRules
          }
          await transport.call('settings.set', {
            key: SHIELD_CONFIG_SETTINGS_KEY,
            value: nextConfig
          })
          return fetchShieldStatus(nextConfig)
        },
        getGlobalSecrets,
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
        setGlobalSecretBinding,
        deleteGlobalSecretBinding
      })
    })(),
    globalSecrets: patchNs('globalSecrets', {
      list: async () => {
        const secrets = await transport.call<ScopedSecretMeta[]>('vault.secret.list', {
          projectId: null
        })
        return (Array.isArray(secrets) ? secrets : []).filter((s) => s.scope === 'global')
      },
      set: async (args: { name: string; value?: string; literalValue?: string }) => {
        const saved = await transport.call<ScopedSecretMeta>('vault.secret.set', {
          name: args.name.trim(),
          value: args.literalValue ?? args.value ?? null,
          scope: 'global',
          projectId: null,
          folderScope: null,
          stage: null,
          exposure: 'sealed',
          binding: 'host-vault',
          externalRef: null
        })
        return mapScopedSecretMetaToBindingSummary(saved)
      },
      delete: async (args: { id?: string; name?: string }) => {
        if (args.id) {
          return Boolean(await transport.call<boolean>('vault.secret.delete', { id: args.id }))
        }
        if (!args.name) return false
        const list = await transport.call<ScopedSecretMeta[]>('vault.secret.list', {
          projectId: null
        })
        const match = (Array.isArray(list) ? list : []).find(
          (item) => item.scope === 'global' && item.name === args.name?.trim()
        )
        if (!match) return false
        return Boolean(await transport.call<boolean>('vault.secret.delete', { id: match.id }))
      }
    }),
    apiKeys: patchNs('apiKeys', {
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
          const res = await transport.call<ApiKeyMeta[] | { keys?: ApiKeyMeta[] }>(
            'vault.apikey.list',
            {}
          )
          const raw = Array.isArray(res) ? res : (res?.keys ?? [])
          return { ok: true as const, value: raw.map((item) => mapApiKeyMetaToEntry(item)) }
        } catch (err) {
          return {
            ok: false as const,
            reason: 'unavailable' as const,
            message: err instanceof Error ? err.message : String(err)
          }
        }
      },
      add: async (args: {
        name: string
        service?: string
        value: string
        allowedHosts: string[]
        allowedMethods?: string[]
        attach: ApiKeyAttach
        envAllowed?: boolean
        envName?: string
        dailyLimit?: number | null
      }) => {
        try {
          const params: AddApiKeyParams = {
            name: args.name.trim(),
            envVar: (args.envName?.trim() || args.name).trim(),
            secretValue: args.value,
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
            dailyLimit:
              typeof args.dailyLimit === 'number' && Number.isFinite(args.dailyLimit)
                ? args.dailyLimit
                : null
          }
          const saved = await transport.call<ApiKeyMeta>('vault.apikey.add', params)
          return { ok: true as const, entry: mapApiKeyMetaToEntry(saved, args.service) }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return { ok: false as const, reason: classifyVaultErrorReason(err), message }
        }
      },
      update: async (args: {
        id: string
        name: string
        service?: string
        value?: string
        allowedHosts: string[]
        allowedMethods?: string[]
        attach: ApiKeyAttach
        envAllowed?: boolean
        envName?: string
        dailyLimit?: number | null
      }) => {
        if (!args.value || !args.value.trim()) {
          return {
            ok: false as const,
            reason: 'invalid' as const,
            message: 'Re-enter the API key value to update this sealed vault entry.'
          }
        }
        try {
          const params: AddApiKeyParams = {
            name: args.name.trim(),
            envVar: (args.envName?.trim() || args.name).trim(),
            secretValue: args.value,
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
            dailyLimit:
              typeof args.dailyLimit === 'number' && Number.isFinite(args.dailyLimit)
                ? args.dailyLimit
                : null
          }
          const saved = await transport.call<ApiKeyMeta>('vault.apikey.add', params)
          if (args.id && saved.id !== args.id) {
            await transport.call<boolean>('vault.apikey.delete', { id: args.id }).catch(() => false)
          }
          return { ok: true as const, entry: mapApiKeyMetaToEntry(saved, args.service) }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return { ok: false as const, reason: classifyVaultErrorReason(err), message }
        }
      },
      delete: async (args: { id: string }) => {
        try {
          const deleted = await transport.call<boolean>('vault.apikey.delete', { id: args.id })
          return deleted
            ? { ok: true as const }
            : { ok: false as const, reason: 'not-found' as const }
        } catch {
          return { ok: false as const, reason: 'unavailable' as const }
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
          return { ok: false as const, reason: 'unavailable' as const }
        } catch {
          return { ok: false as const, reason: 'unavailable' as const }
        }
      },
      copy: async (args: { id: string }) => {
        try {
          const res = await transport.call<{ value?: string }>('vault.apikey.reveal', {
            id: args.id
          })
          if (!res || typeof res.value !== 'string' || !res.value.length) {
            return { ok: false as const, reason: 'unavailable' as const }
          }
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(res.value)
            return { ok: true as const }
          }
          return { ok: false as const, reason: 'unavailable' as const }
        } catch {
          return { ok: false as const, reason: 'unavailable' as const }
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
              caller: { kind: 'cli' as const, label: e.action },
              action: 'key-http' as const,
              approval: 'none' as const,
              useId: e.useId,
              result: e.detail ? `${e.status}: ${e.detail}` : e.status
            }))
        } catch {
          return null
        }
      }
    }),
    managedSudo: {
      status: () => transport.call('vault.sudo.status', {}),
      setEnabled: (enabled: boolean) => transport.call('vault.sudo.set_enabled', { enabled }),
      unlock: (params: Record<string, unknown>) => transport.call('vault.sudo.unlock', params),
      lock: () => transport.call('vault.sudo.lock', {}),
      listRules: () => transport.call('vault.sudo.rules.list', {}),
      addRule: (params: Record<string, unknown>) => transport.call('vault.sudo.rules.add', params),
      deleteRule: (id: string) => transport.call('vault.sudo.rules.delete', { id }),
      toggleRule: (id: string, enabled: boolean) =>
        transport.call('vault.sudo.rules.toggle', { id, enabled }),
      classify: (params: Record<string, unknown>) => transport.call('vault.sudo.classify', params),
      listPendingApprovals: () => transport.call('vault.sudo.pending.list', {}),
      respondApproval: (params: Record<string, unknown>) =>
        transport.call('vault.sudo.pending.respond', params),
      onApprovalRequested: (listener: (request: unknown) => void) =>
        transport.subscribe?.('vault.sudo.approval_requested', (evt) => listener(evt.payload)) ??
        (() => {}),
      onApprovalResolved: (listener: (payload: unknown) => void) =>
        transport.subscribe?.('vault.sudo.approval_resolved', (evt) => listener(evt.payload)) ??
        (() => {}),
      onSessionChanged: (listener: (payload: unknown) => void) =>
        transport.subscribe?.('vault.sudo.session_changed', (evt) => listener(evt.payload)) ??
        (() => {})
    },
    linear: patchNs('linear', {
      onLinkedIssueUpdated: () => () => {},
      status: async () => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.status', {})
        return res.ok ? res.result : { connected: false, authenticated: false }
      },
      readStatus: async () => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.readStatus', {})
        return res.ok ? res.result : { connected: false, authenticated: false }
      },
      getStatus: async () => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.getStatus', {})
        return res.ok ? res.result : { connected: false, authenticated: false }
      },
      connect: async (args: { apiKey: string }) => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.setApiKey', args)
        if (!res.ok) {
          return { ok: false as const, error: res.error?.message ?? 'Failed to connect Linear' }
        }
        return res.result
      },
      setApiKey: async (args: { apiKey: string } | string) => {
        const payload = typeof args === 'string' ? { apiKey: args } : args
        const res = await harpiaClient.call<Record<string, unknown>>('linear.setApiKey', payload)
        if (!res.ok) {
          return { ok: false as const, error: res.error?.message ?? 'Failed to save Linear API key' }
        }
        return res.result
      },
      disconnect: async () => {
        const res = await harpiaClient.call('linear.clearApiKey', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to disconnect Linear')
        }
      },
      clearApiKey: async () => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.clearApiKey', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to clear Linear API key')
        }
        return res.result
      },
      testConnection: async () => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.testConnection', {})
        if (!res.ok) {
          return { ok: false as const, error: res.error?.message ?? 'Linear connection test failed' }
        }
        return res.result
      },
      listTeams: async () => {
        const res = await harpiaClient.call<unknown[]>('linear.listTeams', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to list Linear teams')
        }
        return Array.isArray(res.result) ? res.result : []
      },
      listStates: async (args?: { teamId?: string }) => {
        const res = await harpiaClient.call<unknown[]>('linear.listStates', args ?? {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to list Linear states')
        }
        return Array.isArray(res.result) ? res.result : []
      },
      teamStates: async (args: { teamId: string; workspaceId?: string }) => {
        const res = await harpiaClient.call<unknown[]>('linear.listStates', args)
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to list Linear team states')
        }
        return Array.isArray(res.result) ? res.result : []
      },
      listIssues: async (args?: Record<string, unknown>) => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.listIssues', args ?? {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to list Linear issues')
        }
        return res.result
      },
      searchIssues: async (args: Record<string, unknown>) => {
        const res = await harpiaClient.call<{ items?: unknown[]; issues?: unknown[] }>(
          'linear.searchIssues',
          args
        )
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to search Linear issues')
        }
        if (Array.isArray(res.result)) return res.result
        return Array.isArray(res.result?.items)
          ? res.result.items
          : Array.isArray(res.result?.issues)
            ? res.result.issues
            : []
      },
      createIssue: async (args: Record<string, unknown>) => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.createIssue', args)
        if (!res.ok) {
          return { ok: false as const, error: res.error?.message ?? 'Failed to create Linear issue' }
        }
        return res.result
      },
      updateIssue: async (args: Record<string, unknown>) => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.updateIssue', args)
        if (!res.ok) {
          return { ok: false as const, error: res.error?.message ?? 'Failed to update Linear issue' }
        }
        return res.result
      },
      addComment: async (args: { issueId: string; body: string }) => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.addComment', args)
        if (!res.ok) {
          return { ok: false as const, error: res.error?.message ?? 'Failed to add Linear comment' }
        }
        return res.result
      },
      addIssueComment: async (args: { issueId: string; body: string; workspaceId?: string }) => {
        const res = await harpiaClient.call<Record<string, unknown>>('linear.addComment', args)
        if (!res.ok) {
          return { ok: false as const, error: res.error?.message ?? 'Failed to add Linear comment' }
        }
        return res.result
      }
    }),
    wakatime: patchNs('wakatime', {
      getStatus: async () => {
        const res = await harpiaClient.call('wakatime.getStatus', {})
        return res.ok ? res.result : null
      },
      recordActivity: async (payload?: Record<string, unknown>) => {
        await harpiaClient.call('wakatime.recordActivity', payload ?? {})
      },
      setApiKey: async (arg: string | { apiKey: string }) => {
        const payload = typeof arg === 'string' ? { apiKey: arg } : arg
        const res = await harpiaClient.call('wakatime.setApiKey', payload)
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to save WakaTime API key')
        }
        return res.result
      },
      clearApiKey: async () => {
        const res = await harpiaClient.call('wakatime.clearApiKey', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to clear WakaTime API key')
        }
        return res.result
      },
      setOAuthToken: async (arg: string | { token: string }) => {
        const payload = typeof arg === 'string' ? { token: arg } : arg
        const res = await harpiaClient.call('wakatime.setOAuthToken', payload)
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to save WakaTime OAuth token')
        }
        return res.result
      },
      clearOAuthToken: async () => {
        const res = await harpiaClient.call('wakatime.clearOAuthToken', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to clear WakaTime OAuth token')
        }
        return res.result
      },
      setRelayConfig: async (config: Record<string, unknown>) => {
        const res = await harpiaClient.call('wakatime.setRelayConfig', { config })
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to update WakaTime relay config')
        }
        return res.result
      },
      togglePause: async (arg?: boolean | { paused?: boolean }) => {
        const payload =
          typeof arg === 'boolean' ? { paused: arg } : arg && typeof arg === 'object' ? arg : {}
        const res = await harpiaClient.call('wakatime.togglePause', payload)
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to toggle WakaTime pause')
        }
        return res.result
      },
      syncOpenProjects: async (projects: unknown[] | { projects: unknown[] }) => {
        const payload = Array.isArray(projects) ? { projects } : projects
        const res = await harpiaClient.call('wakatime.syncOpenProjects', payload)
        return res.ok ? res.result : null
      },
      setRemoteOwnedHosts: () => {},
      flush: async () => {
        const res = await harpiaClient.call('wakatime.flush', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to flush WakaTime heartbeats')
        }
        return res.result
      },
      healthCheck: async () => {
        const res = await harpiaClient.call('wakatime.healthCheck', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to check WakaTime health')
        }
        return res.result
      },
      refreshToday: async () => {
        const res = await harpiaClient.call('wakatime.refreshToday', {})
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to refresh WakaTime today stats')
        }
        return res.result
      },
      installCli: async () => {
        const res = await harpiaClient.call('wakatime.getStatus', {})
        return res.ok ? res.result : null
      },
      onStatusChanged: (callback: (snapshot: unknown) => void) =>
        harpiaClient.onWakaTimeStatusChanged(callback)
    }),
    agentPolicy: {
      getGlobal: () => transport.call('policy.global.get', {}),
      setGlobal: (policy: unknown) => transport.call('policy.global.set', policy),
      getProject: (projectId: string) => transport.call('policy.project.get', { projectId }),
      setProject: (policy: unknown) => transport.call('policy.project.set', policy),
      evaluate: (req: unknown) => transport.call('policy.evaluate', req),
      request: (req: unknown) => transport.call('policy.request', req),
      listPendingApprovals: () => transport.call('policy.approval.list', {}),
      resolveApproval: (params: unknown) => transport.call('policy.approval.resolve', params),
      listGrants: (sessionId?: string) =>
        transport.call('policy.grant.list', sessionId ? { sessionId } : {}),
      revokeGrant: (grantId: string) => transport.call('policy.grant.revoke', { grantId }),
      listAudit: (projectId?: string, limit = 100) =>
        transport.call('policy.audit.list', { ...(projectId ? { projectId } : {}), limit }),
      inspectRepoTrust: (projectId: string) => transport.call('policy.repo.inspect', { projectId }),
      importRepoPolicy: (projectId: string) => transport.call('policy.repo.import', { projectId }),
      getBrokerInfo: () => transport.call('policy.broker.info', {}),
      getHookSnippet: (agentId: string) => transport.call('policy.hook.snippet', { agentId }),
      installHook: (agentId: string) => transport.call('policy.hook.install', { agentId }),
      scanWorkspace: (workspaceId: string) => transport.call('policy.workspace.scan', { workspaceId }),
      onApprovalRequested: (cb: (req: unknown) => void) => {
        if (!transport.subscribe) return () => {}
        return transport.subscribe('policy.approval.requested', (evt) => {
          if (evt?.payload) cb(evt.payload)
        })
      },
      onApprovalResolved: (cb: (evt: unknown) => void) => {
        if (!transport.subscribe) return () => {}
        return transport.subscribe('policy.approval.resolved', (evt) => {
          if (evt?.payload) cb(evt.payload)
        })
      },
      onViolationDetected: (cb: (alert: unknown) => void) => {
        if (!transport.subscribe) return () => {}
        return transport.subscribe('policy.violation.detected', (evt) => {
          if (evt?.payload) cb(evt.payload)
        })
      }
    },
    runtimeEnvironments: patchNs('runtimeEnvironments', {
      wslHosts: undefined,
      portForwards: undefined
    })
  }
  const mergedApi = {
    ...baseApi,
    ...patched
  }
  window.api = withFallback(mergedApi, []) as unknown as PreloadApi

  // Apply baseline/saved interface scale immediately on startup (including 100% -> 1.1x host scale).
  const initialZoomLevel = (baseApi.ui as { getZoomLevel?: () => number } | undefined)?.getZoomLevel?.() ?? 0
  if (Number.isFinite(initialZoomLevel)) {
    applyHostZoomLevel(initialZoomLevel)
  }
}
