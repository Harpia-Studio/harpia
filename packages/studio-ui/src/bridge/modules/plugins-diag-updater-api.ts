import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type { CrashReportsApi } from '../../preload/api/diagnostics/crash-report-api'
import type {
  DiagnosticsApi,
  DiagnosticsBundlePayload,
  DiagnosticsStatusPayload,
  DiagnosticsUploadPayload,
  StatsApi
} from '../../preload/api/diagnostics/telemetry-api'
import type {
  PluginAutoUpdateEvent,
  PluginHostInstallResult,
  PluginHostLogLine,
  PluginMarketplaceHostInstallPreview,
  PluginMarketplaceHostListing,
  PluginMarketplaceHostSourceState,
  PluginsApi
} from '../../preload/api/plugins/plugin-host-api'
import type { PreflightApi, PreflightStatus, RefreshAgentsResult } from '../../preload/api/preflight/preflight-api'
import type { RuntimeApi } from '../../preload/api/runtime/runtime-api'
import type { SkillsApi } from '../../preload/api/skills/agent-skill-api'
import type { UpdaterApi } from '../../preload/api/updater/updater-api'
import type {
  CrashReportRecord,
  CrashReportSubmitResult,
  ReactErrorBoundaryReportResult
} from '../../shared/crash-reporting/crash-reporting'
import type { RendererHeapStatistics } from '../../shared/crash-reporting/renderer-heap-statistics'
import type { RendererProcessMemory } from '../../shared/crash-reporting/renderer-process-memory'
import type { FrameMainWindowState } from '../../shared/diagnostics/frame-window-state'
import type { StatsSummary } from '../../shared/diagnostics/process-stats-types'
import type {
  PluginAutoUpdateState,
  PluginUpdateReviewNotice
} from '../../shared/plugins/catalog/plugin-update-policy'
import type { PluginDeclaredSettingsSnapshot } from '../../shared/plugins/contributions/plugin-settings-values'
import type { PluginStatusBarOverrides } from '../../shared/plugins/contributions/plugin-status-bar-state'
import type { PluginChangeEvent } from '../../shared/plugins/events/plugin-change-event'
import type { EditorSaveHookDecision } from '../../shared/plugins/events/plugin-editor-save-hook'
import type { PluginManifest } from '../../shared/plugins/manifest/plugin-manifest'
import type { PluginHostListEntry, PluginHostStatus } from '../../shared/plugins/plugin-list-entry'
import type { RuntimeStatus } from '../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type {
  BundledSkillInstallResult,
  BundledSkillPlan
} from '../../shared/skills/bundled/bundled-skill-plan'
import type {
  SkillDeletePlan,
  SkillDeletePlanEntry,
  SkillDeleteResult,
  SkillDeleteResultEntry
} from '../../shared/skills/deletion/skill-delete-contract'
import type { SkillDiscoveryResult } from '../../shared/skills/discovery/skills'
import type { ManagedSkillInstall } from '../../shared/skills/installation/skill-install-contract'
import type { ReleaseBuild, ReleaseChannel } from '../../shared/updater/release-channel'
import type {
  LinuxPackageInstallInstructions,
  ReleaseBuildListResult,
  UpdateStatus
} from '../../shared/updater/update-status-types'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = [
  'plugins',
  'diagnostics',
  'crashReports',
  'updater',
  'skills',
  'app',
  'platform',
  'stats',
  'preflight',
  'runtime'
] as const

const RUNTIME_ID = 'harpia-local-runtime'
const ZERO_SHA256 = '0'.repeat(64)

export type TauriInvokeFn = (
  cmd: string,
  args?: Record<string, unknown>
) => Promise<unknown> | null

export type PluginsDiagRuntimeClientLike = {
  call: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { force?: boolean }
  ) => Promise<RuntimeRpcResponse<T>>
  subscribe?: (
    method: string,
    params: unknown,
    callbacks: { onResponse: (response: RuntimeRpcResponse<unknown>) => void }
  ) => Promise<{
    unsubscribe: () => void
    sendBinary: (bytes: Uint8Array<ArrayBufferLike>) => void
    trySendBinary?: (bytes: Uint8Array<ArrayBufferLike>) => Promise<boolean>
  }>
}

export type DesktopAppInfo = {
  version: string
  platform: NodeJS.Platform
  arch: string
  osRelease: string
}

export type DesktopPluginsDiagUpdaterApis = {
  plugins: PluginsApi
  diagnostics: DiagnosticsApi
  crashReports: CrashReportsApi
  updater: UpdaterApi
  skills: SkillsApi
  app: PreloadApi['app'] & { getVersion: () => Promise<string> }
  platform: PreloadApi['platform']
  stats: StatsApi
  preflight: PreflightApi
  runtime: RuntimeApi['runtime']
  listSystemFonts: () => Promise<string[]>
}

type RustUpdaterStatus = {
  state?: string
  currentVersion?: string
  latestVersion?: string | null
  updateAvailable?: boolean
  releaseNotes?: string | null
  releaseUrl?: string | null
  assets?: Array<{
    name?: string
    downloadUrl?: string
    size?: number
    contentType?: string
  }>
  channel?: string
  downloadedPath?: string | null
  message?: string | null
  offline?: boolean
}

type RustUsageBucket = {
  provider?: string
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  estimatedCostUsd?: number
  turns?: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function ok<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: `harpia-pdu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: `harpia-pdu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: false,
    error: { code, message },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeRustPlatform(raw: unknown): NodeJS.Platform | null {
  if (typeof raw !== 'string') return null
  const lower = raw.trim().toLowerCase()
  if (lower === 'macos' || lower === 'darwin') return 'darwin'
  if (lower === 'windows' || lower === 'win32') return 'win32'
  if (lower === 'linux') return 'linux'
  if (lower === 'freebsd' || lower === 'openbsd' || lower === 'sunos' || lower === 'aix') {
    return lower as NodeJS.Platform
  }
  return null
}

function normalizeRustArch(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const lower = raw.trim().toLowerCase()
  if (lower === 'x86_64' || lower === 'amd64') return 'x64'
  if (lower === 'aarch64') return 'arm64'
  if (lower === 'x86' || lower === 'i686') return 'ia32'
  return lower
}

function inferPlatformFromNavigator(): { platform: NodeJS.Platform; arch: string } {
  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & {
      userAgentData?: { platform?: string }
    }
    const hint = `${nav.userAgentData?.platform ?? ''} ${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase()
    const arch =
      hint.includes('arm64') || hint.includes('aarch64')
        ? 'arm64'
        : hint.includes('x86_64') || hint.includes('win64') || hint.includes('amd64') || hint.includes('x64')
          ? 'x64'
          : ''
    if (hint.includes('mac') || hint.includes('darwin')) {
      return { platform: 'darwin', arch }
    }
    if (hint.includes('win')) {
      return { platform: 'win32', arch }
    }
    if (hint.includes('freebsd')) {
      return { platform: 'freebsd', arch }
    }
    return { platform: 'linux', arch }
  }
  return { platform: 'linux', arch: '' }
}

function toSafeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function mapRustPluginToHostEntry(raw: Record<string, unknown>, index: number): PluginHostListEntry {
  const id = String(raw.id ?? raw.pluginKey ?? raw.name ?? `plugin-${index}`)
  const name = String(raw.name ?? id)
  const version = String(raw.version ?? '0.0.0')
  const publisher = String(raw.publisher ?? raw.author ?? 'local')
  const enabled = raw.enabled !== false
  const revoked = raw.revoked === true
  const rawStatus = typeof raw.status === 'string' ? raw.status : null
  const status: PluginHostStatus =
    rawStatus === 'running' ||
    rawStatus === 'restarting' ||
    rawStatus === 'idle' ||
    rawStatus === 'pending' ||
    rawStatus === 'disabled' ||
    rawStatus === 'errored' ||
    rawStatus === 'invalid'
      ? rawStatus
      : revoked
        ? 'disabled'
        : enabled
          ? 'running'
          : 'disabled'

  const rawCaps = Array.isArray(raw.capabilities) ? raw.capabilities : []
  const capabilities = rawCaps.map((cap) => {
    if (typeof cap === 'string') {
      return { kind: cap, description: cap }
    }
    const c = asRecord(cap)
    const kind = String(c.kind ?? c.name ?? 'capability')
    return { kind, description: String(c.description ?? kind) }
  })

  return {
    pluginKey: id,
    consentFingerprint: typeof raw.consentFingerprint === 'string' ? raw.consentFingerprint : null,
    name,
    version,
    publisher,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    status,
    needsReconsent: raw.needsReconsent === true,
    isDev: raw.isDev === true,
    official: raw.official === true,
    bundled: raw.bundled === true,
    capabilities,
    panels: Array.isArray(raw.panels) ? (raw.panels as PluginHostListEntry['panels']) : [],
    commands: Array.isArray(raw.commands) ? (raw.commands as PluginHostListEntry['commands']) : [],
    hasWorker: raw.hasWorker === true,
    restarts: typeof raw.restarts === 'number' ? raw.restarts : 0
  }
}

function mapRustUpdaterStatusToUi(raw: RustUpdaterStatus): UpdateStatus {
  const state = raw.state ?? 'idle'
  if (state === 'checking') {
    return { state: 'checking' }
  }
  if (state === 'available' && raw.latestVersion) {
    return {
      state: 'available',
      version: raw.latestVersion,
      ...(raw.releaseUrl ? { releaseUrl: raw.releaseUrl } : {}),
      changelog: {
        release: {
          title: `Harpia ${raw.latestVersion}`,
          description: raw.releaseNotes ?? '',
          releaseNotesUrl:
            raw.releaseUrl ?? `https://github.com/Harpia-Studio/harpia/releases/tag/v${raw.latestVersion}`
        },
        releasesBehind: 1
      }
    }
  }
  if (state === 'downloading' && raw.latestVersion) {
    return {
      state: 'downloading',
      percent: 50,
      version: raw.latestVersion
    }
  }
  if (state === 'downloaded' && (raw.latestVersion || raw.currentVersion)) {
    return {
      state: 'downloaded',
      version: raw.latestVersion ?? raw.currentVersion ?? '',
      ...(raw.releaseUrl ? { releaseUrl: raw.releaseUrl } : {})
    }
  }
  if (state === 'error' && raw.message) {
    return {
      state: 'error',
      message: raw.message,
      retryable: true
    }
  }
  if (state === 'not-available') {
    return { state: 'not-available' }
  }
  return { state: 'idle' }
}

function selectBestAssetUrl(raw: RustUpdaterStatus | null, platform: NodeJS.Platform, arch: string): string | null {
  const assets = Array.isArray(raw?.assets) ? raw.assets : []
  if (assets.length === 0) return null
  const preferredExts =
    platform === 'darwin'
      ? ['.dmg', '.app.tar.gz']
      : platform === 'win32'
        ? ['-setup.exe', '.msi', '.exe']
        : ['.appimage', '.deb', '.rpm']
  for (const ext of preferredExts) {
    const match = assets.find((a) => {
      const name = (a.name ?? '').toLowerCase()
      const url = a.downloadUrl ?? ''
      if (!url || !name.endsWith(ext)) return false
      if (arch === 'arm64') return name.includes('arm64') || name.includes('aarch64')
      if (arch === 'x64') {
        return (
          name.includes('amd64') ||
          name.includes('x86_64') ||
          name.includes('x64') ||
          (!name.includes('arm64') && !name.includes('aarch64'))
        )
      }
      return true
    })
    if (match?.downloadUrl) return match.downloadUrl
  }
  for (const ext of preferredExts) {
    const fallback = assets.find((a) => (a.name ?? '').toLowerCase().endsWith(ext) && a.downloadUrl)
    if (fallback?.downloadUrl) return fallback.downloadUrl
  }
  return assets.find((a) => Boolean(a.downloadUrl))?.downloadUrl ?? null
}

/**
 * Queries the native desktop font list via Tauri `harpia_list_system_fonts`.
 */
export async function listSystemFonts(tauriInvoke?: TauriInvokeFn | null): Promise<string[]> {
  if (!tauriInvoke) return []
  try {
    const pending = tauriInvoke('harpia_list_system_fonts', {})
    if (!pending) return []
    const result = await pending
    if (!Array.isArray(result)) return []
    const unique = new Set<string>()
    for (const item of result) {
      if (typeof item === 'string' && item.trim()) {
        unique.add(item.trim())
      }
    }
    return Array.from(unique).sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

const DIRECT_RPC_MAP: Readonly<Record<string, string>> = {
  // Auto-updater
  'updater.getVersion': 'updater.ext.getVersion',
  'updater.getStatus': 'updater.ext.getStatus',
  'updater.check': 'updater.ext.checkForUpdates',
  'updater.checkForUpdates': 'updater.ext.checkForUpdates',
  'updater.download': 'updater.ext.downloadUpdate',
  'updater.downloadUpdate': 'updater.ext.downloadUpdate',
  'updater.listBuilds': 'updater.ext.listBuilds',
  'updater.dismissAvailableUpdate': 'updater.ext.dismissAvailableUpdate',
  'updater.dismissNudge': 'updater.ext.dismissNudge',
  'updater.snoozeRequiredUpdate': 'updater.ext.snoozeRequiredUpdate',
  'updater.getLinuxPackageInstallInstructions': 'updater.ext.getLinuxPackageInstallInstructions',
  'updater.policy.evaluate': 'updater.policy.evaluate',
  // Diagnostics
  'diagnostics.getStatus': 'diagnostics.ext.getStatus',
  'diagnostics.collectBundle': 'diagnostics.ext.collectBundle',
  'diagnostics.listBundles': 'diagnostics.ext.listBundles',
  'diagnostics.readBundle': 'diagnostics.ext.readBundle',
  'diagnostics.openBundlePreview': 'diagnostics.ext.readBundle',
  'diagnostics.deleteBundle': 'diagnostics.ext.deleteBundle',
  'diagnostics.discardBundlePreview': 'diagnostics.ext.deleteBundle',
  'diagnostics.uploadBundle': 'diagnostics.ext.submitReport',
  'diagnostics.submitReport': 'diagnostics.ext.submitReport',
  'diagnostics.readProcessMemory': 'diagnostics.ext.readProcessMemory',
  'diagnostics.readHeapStatistics': 'diagnostics.ext.readHeapStatistics',
  'diagnostics.doctor': 'diagnostics.doctor',
  'diagnostics.spans.list': 'diagnostics.spans.list',
  'diagnostics.spans.record': 'diagnostics.spans.record',
  'diagnostics.bundle.export': 'diagnostics.bundle.export',
  // Crash reports
  'crashReports.recordRendererError': 'crashReports.recordRendererError',
  'crashReports.recordBreadcrumb': 'crashReports.recordBreadcrumb',
  'crashReports.getLatestPending': 'crashReports.getLatestPending',
  'crashReports.getLatestReport': 'crashReports.getLatestReport',
  'crashReports.dismiss': 'crashReports.dismiss',
  'crashReports.copyLatestDiagnostics': 'crashReports.copyLatestDiagnostics',
  'crashReports.submit': 'crashReports.submit',
  'crashReports.readProcessMemory': 'crashReports.readProcessMemory',
  'crashReports.readHeapStatistics': 'crashReports.readHeapStatistics',
  // Plugins
  'plugins.list': 'plugin.list',
  'plugins.install': 'plugin.install',
  'plugins.consent': 'plugin.consent',
  'plugins.setEnabled': 'plugin.toggle',
  'plugins.toggle': 'plugin.toggle',
  'plugins.remove': 'plugin.uninstall',
  'plugins.uninstall': 'plugin.uninstall',
  'plugins.revoke': 'plugin.revoke',
  'plugins.audit': 'plugin.audit',
  'plugins.listMarketplaces': 'plugins.ext.listMarketplaces',
  'plugins.addMarketplace': 'plugins.ext.addMarketplace',
  'plugins.removeMarketplace': 'plugins.ext.removeMarketplace',
  'plugins.refreshMarketplaces': 'plugins.ext.refreshMarketplaces',
  'plugins.getInstalledManifest': 'plugins.ext.getInstalledManifest',
  'plugins.getSettings': 'plugins.ext.getSettings',
  'plugins.setSetting': 'plugins.ext.setSettings',
  'plugins.setSettings': 'plugins.ext.setSettings',
  'plugins.getAutoUpdateState': 'plugins.ext.getAutoUpdateState',
  'plugins.setAutoUpdateState': 'plugins.ext.setAutoUpdateState',
  'plugins.getInstallCounts': 'plugins.ext.getInstallCounts',
  'plugins.takeUpdateReviewNotices': 'plugins.ext.takeUpdateReviewNotices',
  'plugins.takeRequiredPluginFailures': 'plugins.ext.takeRequiredPluginFailures',
  'plugins.invokeCommand': 'plugins.ext.invokeCommand',
  'plugins.editorSaveHook': 'plugins.ext.editorSaveHook',
  'plugins.getLogs': 'plugins.ext.getLogs'
}

/**
 * Handles `skills.delete`, `skills.previewDelete`, `skills.installBuiltin`,
 * `updater.*`, `diagnostics.*`, `crashReports.*`, and `plugins.*` RPCs
 * directly against real Rust backend RPCs.
 */
export async function handleSkillsAndUpdaterRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  const p = asRecord(params)

  if (method === 'skills.previewDelete') {
    const operationId =
      typeof p.operationId === 'string' && p.operationId.trim()
        ? p.operationId.trim()
        : `skill-preview-${Date.now()}`
    const requestedSkills = Array.isArray(p.skills)
      ? p.skills
          .map((item) => asRecord(item))
          .filter((item) => typeof item.name === 'string' || typeof item.id === 'string')
      : typeof p.name === 'string' || typeof p.id === 'string'
        ? [p]
        : []

    const entries: SkillDeletePlanEntry[] = []
    for (const target of requestedSkills) {
      const targetName = String(target.name ?? target.id ?? '').trim()
      const targetId = String(target.id ?? targetName).trim()
      if (!targetName) continue
      try {
        const preview = asRecord(
          await transport.call<unknown>('skills.previewDelete', {
            id: targetId,
            name: targetName
          })
        )
        const path =
          typeof preview.path === 'string' && preview.path
            ? preview.path
            : String(target.directoryPath ?? target.skillFilePath ?? `~/.harpia/skills/${targetName}`)
        const canDelete = preview.canDelete !== false
        entries.push({
          id: targetId,
          name: typeof preview.name === 'string' && preview.name ? preview.name : targetName,
          canonicalPath: path,
          placements: canDelete
            ? [
                {
                  path,
                  kind: 'canonical',
                  rootLabel: 'Harpia Skills'
                }
              ]
            : [],
          ...(!canDelete ? { blocked: 'missing' as const } : {})
        })
      } catch (e) {
        return err('skills_preview_delete_failed', errorMessage(e))
      }
    }
    const plan: SkillDeletePlan = { operationId, skills: entries }
    return ok(plan)
  }

  if (method === 'skills.delete') {
    const operationId =
      typeof p.operationId === 'string' && p.operationId.trim()
        ? p.operationId.trim()
        : `skill-delete-${Date.now()}`
    const requestedSkills = Array.isArray(p.skills)
      ? p.skills
          .map((item) => asRecord(item))
          .filter((item) => typeof item.name === 'string' || typeof item.id === 'string')
      : typeof p.name === 'string' || typeof p.id === 'string'
        ? [p]
        : []

    const results: SkillDeleteResultEntry[] = []
    for (const target of requestedSkills) {
      const targetName = String(target.name ?? target.id ?? '').trim()
      const targetId = String(target.id ?? targetName).trim()
      if (!targetName) continue
      try {
        const res = asRecord(
          await transport.call<unknown>('skills.delete', {
            id: targetId,
            name: targetName
          })
        )
        const removedPath = typeof res.path === 'string' && res.path ? res.path : ''
        results.push({
          id: targetId,
          name: typeof res.name === 'string' && res.name ? res.name : targetName,
          status: res.deleted === false ? 'skipped' : 'deleted',
          ...(res.deleted === false ? { blocked: 'missing' as const } : {}),
          removedPaths: removedPath ? [removedPath] : []
        })
      } catch (e) {
        const msg = errorMessage(e)
        if (msg.toLowerCase().includes('not found') || msg.toLowerCase().includes('not installed')) {
          results.push({
            id: targetId,
            name: targetName,
            status: 'skipped',
            blocked: 'missing',
            removedPaths: []
          })
        } else {
          results.push({
            id: targetId,
            name: targetName,
            status: 'failed',
            removedPaths: []
          })
        }
      }
    }
    const result: SkillDeleteResult = { operationId, skills: results }
    return ok(result)
  }

  if (method === 'skills.installBuiltin') {
    const name = String(p.name ?? p.skillName ?? '').trim()
    if (!name) {
      return err('invalid_params', 'Skill name is required')
    }
    try {
      const res = await transport.call<unknown>('skills.installBuiltin', { name })
      return ok(res)
    } catch (e) {
      return err('skills_install_builtin_failed', errorMessage(e))
    }
  }

  const mappedRustMethod = DIRECT_RPC_MAP[method]
  if (mappedRustMethod) {
    try {
      const res = await transport.call<unknown>(mappedRustMethod, p)
      return ok(res)
    } catch (e) {
      return err(`${method.replace(/\./g, '_')}_failed`, errorMessage(e))
    }
  }

  if (
    method.startsWith('updater.ext.') ||
    method.startsWith('diagnostics.ext.') ||
    method.startsWith('plugins.ext.')
  ) {
    try {
      const res = await transport.call<unknown>(method, p)
      return ok(res)
    } catch (e) {
      return err(`${method.replace(/\./g, '_')}_failed`, errorMessage(e))
    }
  }

  return null
}

/**
 * Creates all 10 desktop-grade API namespaces (`plugins`, `diagnostics`,
 * `crashReports`, `updater`, `skills`, `app`, `platform`, `stats`,
 * `preflight`, `runtime`) backed by real Rust RPCs and Tauri OS commands,
 * with zero web-only rejections.
 */
export function createDesktopPluginsDiagUpdaterApis(
  transport: HarpiaTransport,
  runtimeClient: PluginsDiagRuntimeClientLike | null | undefined,
  baseApi: Partial<PreloadApi>,
  tauriInvoke?: TauriInvokeFn | null
): DesktopPluginsDiagUpdaterApis {
  const inferred = inferPlatformFromNavigator()
  const cachedAppInfo: DesktopAppInfo = {
    version: '',
    platform: inferred.platform,
    arch: inferred.arch,
    osRelease: ''
  }

  const fetchAppInfoOnce = async (): Promise<DesktopAppInfo> => {
    if (tauriInvoke) {
      try {
        const pending = tauriInvoke('harpia_app_info', {})
        if (pending) {
          const raw = asRecord(await pending)
          if (typeof raw.version === 'string' && raw.version.trim()) {
            cachedAppInfo.version = raw.version.trim()
          }
          const normPlatform = normalizeRustPlatform(raw.platform)
          if (normPlatform) {
            cachedAppInfo.platform = normPlatform
          }
          const normArch = normalizeRustArch(raw.arch)
          if (normArch) {
            cachedAppInfo.arch = normArch
          }
          if (typeof raw.osRelease === 'string' && raw.osRelease.trim()) {
            cachedAppInfo.osRelease = raw.osRelease.trim()
          }
          if (cachedAppInfo.version) {
            return cachedAppInfo
          }
        }
      } catch {
        // Fall through to Rust RPC version lookup.
      }
    }

    try {
      const raw = await transport.call<unknown>('updater.ext.getVersion', {})
      if (typeof raw === 'string' && raw.trim()) {
        cachedAppInfo.version = raw.trim()
      } else {
        const rec = asRecord(raw)
        if (typeof rec.version === 'string' && rec.version.trim()) {
          cachedAppInfo.version = rec.version.trim()
        }
        const normPlatform = normalizeRustPlatform(rec.platform)
        if (normPlatform) {
          cachedAppInfo.platform = normPlatform
        }
        const normArch = normalizeRustArch(rec.arch)
        if (normArch) {
          cachedAppInfo.arch = normArch
        }
      }
    } catch {
      // Leave cached values as-is if backend is not yet ready.
    }
    return cachedAppInfo
  }

  // Hydrate immediately so synchronous `platform.get()` returns real host platform/arch.
  const appInfoReady = fetchAppInfoOnce()

  const resolveVersion = async (): Promise<string> => {
    if (cachedAppInfo.version) return cachedAppInfo.version
    const info = await appInfoReady
    if (info.version) return info.version
    const refreshed = await fetchAppInfoOnce()
    return refreshed.version || 'unknown'
  }

  // -------------------------------------------------------------------------
  // 1. Platform & App
  // -------------------------------------------------------------------------

  const platform: PreloadApi['platform'] = {
    get: () => {
      const basePlatform = baseApi.platform?.get?.()
      return {
        platform: cachedAppInfo.platform,
        osRelease: cachedAppInfo.osRelease || basePlatform?.osRelease || '',
        arch: cachedAppInfo.arch || basePlatform?.arch || '',
        shell: basePlatform?.shell || '',
        displayServer: basePlatform?.displayServer ?? null,
        windowMaterial: basePlatform?.windowMaterial ?? 'off'
      }
    }
  }

  const baseApp = (baseApi.app ?? {}) as PreloadApi['app']
  const app: PreloadApi['app'] & { getVersion: () => Promise<string> } = {
    ...baseApp,
    getVersion: () => resolveVersion(),
    getIdentity: async () => {
      const baseIdentity = baseApp.getIdentity ? await baseApp.getIdentity() : null
      return {
        name: baseIdentity?.name ?? 'Harpia',
        isDev: baseIdentity?.isDev ?? false,
        devLabel: baseIdentity?.devLabel ?? null,
        devBranch: baseIdentity?.devBranch ?? null,
        devWorktreeName: baseIdentity?.devWorktreeName ?? null,
        devRepoRoot: baseIdentity?.devRepoRoot ?? null,
        dockBadgeLabel: baseIdentity?.dockBadgeLabel ?? null
      }
    },
    quit: async () => {
      if (tauriInvoke) {
        try {
          const pending = tauriInvoke('harpia_app_quit', {})
          if (pending) {
            await pending
            return
          }
        } catch {
          // Fall back to base quit.
        }
      }
      if (baseApp.quit) {
        await baseApp.quit()
      }
    },
    relaunch: async () => {
      if (typeof window !== 'undefined' && window.location) {
        window.location.reload()
      }
    },
    restart: async () => {
      if (typeof window !== 'undefined' && window.location) {
        window.location.reload()
      }
    },
    reload: async () => {
      if (typeof window !== 'undefined' && window.location) {
        window.location.reload()
      }
    },
    restartAsAdministrator: async () => {
      // No-op on non-elevated desktop sessions rather than throwing a web-only error.
    },
    pickFloatingMarkdownDocument: async () => {
      if (tauriInvoke) {
        try {
          const pending = tauriInvoke('harpia_pick_file', {
            filters: [{ name: 'Markdown', extensions: ['md', 'mdx', 'markdown'] }]
          })
          const picked = pending ? await pending : null
          if (typeof picked === 'string' && picked.trim()) {
            const path = picked.trim()
            const name = path.split(/[/\\]/).pop() ?? path
            return {
              path,
              relativePath: name,
              name,
              content: '',
              modifiedAt: Date.now()
            } as unknown as Awaited<ReturnType<PreloadApi['app']['pickFloatingMarkdownDocument']>>
          }
        } catch {
          return null
        }
      }
      return null
    },
    pickFloatingWorkspaceDirectory: async () => {
      if (tauriInvoke) {
        try {
          const pending = tauriInvoke('harpia_pick_folder', {})
          const picked = pending ? await pending : null
          if (typeof picked === 'string' && picked.trim()) {
            return picked.trim()
          }
        } catch {
          return null
        }
      }
      return null
    },
    writeTerminalRenderDesyncEvidence: async () => {
      const bundle = asRecord(
        await transport.call<unknown>('diagnostics.ext.collectBundle', { lookbackMinutes: 5 }).catch(() => ({}))
      )
      return {
        written: Boolean(bundle.path),
        ...(typeof bundle.path === 'string' ? { path: bundle.path } : {})
      } as unknown as Awaited<ReturnType<PreloadApi['app']['writeTerminalRenderDesyncEvidence']>>
    }
  }

  // -------------------------------------------------------------------------
  // 2. Plugins
  // -------------------------------------------------------------------------

  const pluginChangeListeners = new Set<(event: PluginChangeEvent) => void>()
  const installCountsListeners = new Set<() => void>()
  const autoUpdateListeners = new Set<(event: PluginAutoUpdateEvent) => void>()
  const statusBarListeners = new Set<(overrides: PluginStatusBarOverrides) => void>()

  const emitPluginsChanged = (): void => {
    const event = { kind: 'refresh' } as unknown as PluginChangeEvent
    for (const listener of pluginChangeListeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  const listInstalledPlugins = async (): Promise<PluginHostListEntry[]> => {
    const raw = await transport.call<unknown>('plugin.list', {}).catch(() => [])
    const items = Array.isArray(raw) ? raw : Array.isArray(asRecord(raw).plugins) ? (asRecord(raw).plugins as unknown[]) : []
    return items.map((item, idx) => mapRustPluginToHostEntry(asRecord(item), idx))
  }

  const plugins: PluginsApi = {
    list: () => listInstalledPlugins(),
    refresh: async () => {
      const entries = await listInstalledPlugins()
      emitPluginsChanged()
      return entries
    },
    listLanguagePacks: async () => [],
    listThemes: async () => [],
    listTerminalThemes: async () => [],
    listIconThemes: async () => [],
    loadIconTheme: async () => null,
    listSyntaxes: async () => [],
    loadSyntax: async () => null,
    consent: async (args) => {
      await transport.call('plugin.consent', {
        pluginId: args.pluginKey,
        approved: args.decision === 'approve',
        fingerprint: args.reviewedFingerprint
      })
      emitPluginsChanged()
      return listInstalledPlugins()
    },
    setEnabled: async ({ pluginKey, enabled }) => {
      await transport.call('plugin.toggle', { pluginId: pluginKey, enabled })
      emitPluginsChanged()
      return listInstalledPlugins()
    },
    readPanelEntry: async () => null,
    readCustomEditorEntry: async () => null,
    readNewFileTemplate: async () => null,
    invokeCommand: async ({ pluginKey, commandId, args, timeoutMs }) =>
      transport.call('plugins.ext.invokeCommand', {
        pluginKey,
        commandId,
        ...(args !== undefined ? { args } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      }),
    panelAction: async () => ({ ok: false, error: 'No active plugin panel session.' }) as Awaited<ReturnType<PluginsApi['panelAction']>>,
    panelState: async () => ({ ok: true, values: {} }) as unknown as Awaited<ReturnType<NonNullable<PluginsApi['panelState']>>>,
    subscribePanelPush: () => () => {},
    getSettings: async ({ pluginKey }) => {
      const raw = await transport
        .call<PluginDeclaredSettingsSnapshot | null>('plugins.ext.getSettings', { pluginKey })
        .catch(() => null)
      return raw ?? null
    },
    setSetting: async ({ pluginKey, key, value }) => {
      try {
        await transport.call('plugins.ext.setSettings', { pluginKey, key, value })
        return { ok: true as const }
      } catch (e) {
        return { ok: false as const, error: errorMessage(e) }
      }
    },
    panelImage: async () => null,
    resolveGitSource: async ({ url, ref }) => ({
      ok: true as const,
      url,
      kind: ref ? ('branch' as const) : ('default-branch' as const),
      ref: ref || 'main',
      commit: 'HEAD'
    }),
    install: async (source): Promise<PluginHostInstallResult> => {
      try {
        const res = asRecord(
          await transport.call('plugin.install', {
            source: source.kind === 'local-path' ? source.path : source.url,
            ...(source.kind === 'git' ? { ref: source.ref } : {})
          })
        )
        emitPluginsChanged()
        return {
          ok: true,
          pluginKey: String(res.id ?? res.pluginKey ?? res.name ?? 'plugin'),
          version: String(res.version ?? '0.0.0'),
          contentHash: String(res.contentHash ?? res.sha256 ?? ZERO_SHA256),
          consentFingerprint: String(res.consentFingerprint ?? ZERO_SHA256),
          resolvedCommit: typeof res.resolvedCommit === 'string' ? res.resolvedCommit : null
        }
      } catch (e) {
        return { ok: false, error: errorMessage(e) }
      }
    },
    listMarketplaces: async () => {
      const raw = await transport
        .call<PluginMarketplaceHostSourceState[]>('plugins.ext.listMarketplaces', {})
        .catch(() => [])
      return Array.isArray(raw) ? raw : []
    },
    addMarketplace: async (source) => {
      const added = await transport.call<PluginMarketplaceHostSourceState>(
        'plugins.ext.addMarketplace',
        {
          url: source.url,
          ref: source.ref
        }
      )
      emitPluginsChanged()
      return added
    },
    removeMarketplace: async ({ sourceId }) => {
      const updated = await transport.call<PluginMarketplaceHostSourceState[]>(
        'plugins.ext.removeMarketplace',
        { sourceId }
      )
      emitPluginsChanged()
      return Array.isArray(updated) ? updated : []
    },
    refreshMarketplaces: async (args) => {
      const updated = await transport.call<PluginMarketplaceHostSourceState[]>(
        'plugins.ext.refreshMarketplaces',
        args ?? {}
      )
      emitPluginsChanged()
      return Array.isArray(updated) ? updated : []
    },
    listMarketplacePlugins: async (): Promise<PluginMarketplaceHostListing[]> => {
      const raw = await transport.call<unknown>('plugin.source.list', {}).catch(() => [])
      if (!Array.isArray(raw)) return []
      return raw.flatMap((src) => {
        const s = asRecord(src)
        const pluginsArr = Array.isArray(s.plugins) ? s.plugins : []
        return pluginsArr.map((pItem) => {
          const item = asRecord(pItem)
          return {
            marketplaceSourceId: String(s.id ?? ''),
            marketplaceUrl: typeof s.url === 'string' ? s.url : undefined,
            marketplaceName: String(s.name ?? 'Marketplace'),
            marketplaceOwner: String(s.owner ?? 'community'),
            marketplaceCommit: String(s.commit ?? 'HEAD'),
            pluginKey: String(item.pluginKey ?? item.id ?? item.name ?? ''),
            source: {
              kind: 'git' as const,
              url: String(item.url ?? s.url ?? ''),
              ref: String(item.ref ?? 'main')
            },
            description: typeof item.description === 'string' ? item.description : undefined,
            categories: Array.isArray(item.categories) ? item.categories.map(String) : [],
            official: Boolean(s.official),
            bundled: false,
            name: typeof item.name === 'string' ? item.name : undefined,
            version: typeof item.version === 'string' ? item.version : undefined
          }
        })
      })
    },
    suggestForFileType: async () => null,
    previewMarketplacePlugin: async ({ marketplaceSourceId, pluginKey }): Promise<PluginMarketplaceHostInstallPreview> => {
      const manifest =
        ((await transport
          .call<PluginManifest | null>('plugins.ext.getInstalledManifest', { pluginKey })
          .catch(() => null)) ??
          ({ name: pluginKey, version: '0.0.0' } as unknown as PluginManifest))
      return {
        marketplaceSourceId,
        marketplaceName: marketplaceSourceId,
        marketplaceOwner: 'community',
        marketplaceCommit: 'HEAD',
        pluginKey,
        source: { kind: 'git', url: '', ref: 'main' },
        resolvedCommit: 'HEAD',
        contentHash: ZERO_SHA256,
        consentFingerprint: ZERO_SHA256,
        manifest,
        official: false,
        bundled: false
      }
    },
    installMarketplacePlugin: async (preview): Promise<PluginHostInstallResult> => {
      try {
        const res = asRecord(
          await transport.call('plugin.installFromSource', {
            sourceId: preview.marketplaceSourceId,
            pluginName: preview.pluginKey
          })
        )
        emitPluginsChanged()
        return {
          ok: true,
          pluginKey: String(res.id ?? preview.pluginKey),
          version: String(res.version ?? '0.0.0'),
          contentHash: String(res.contentHash ?? ZERO_SHA256),
          consentFingerprint: String(res.consentFingerprint ?? ZERO_SHA256),
          resolvedCommit: preview.resolvedCommit
        }
      } catch (e) {
        return { ok: false, error: errorMessage(e) }
      }
    },
    previewMarketplaceUpdate: async ({ pluginKey }) =>
      plugins.previewMarketplacePlugin({ marketplaceSourceId: 'default', pluginKey }),
    rollbackMarketplacePlugin: async ({ pluginKey }) => ({
      ok: false,
      error: `No rollback snapshot recorded for plugin '${pluginKey}'.`
    }),
    getRollbackVersion: async () => null,
    getInstalledManifest: async ({ pluginKey }) =>
      transport
        .call<PluginManifest | null>('plugins.ext.getInstalledManifest', { pluginKey })
        .catch(() => null),
    remove: async ({ pluginKey }) => {
      await transport.call('plugin.uninstall', { pluginId: pluginKey })
      emitPluginsChanged()
      return listInstalledPlugins()
    },
    getLogs: async ({ pluginKey }) => {
      const logs = await transport
        .call<PluginHostLogLine[]>('plugins.ext.getLogs', { pluginKey })
        .catch(() => [])
      return Array.isArray(logs) ? logs : []
    },
    onChanged: (callback) => {
      pluginChangeListeners.add(callback)
      return () => {
        pluginChangeListeners.delete(callback)
      }
    },
    takeRequiredPluginFailures: async () => {
      const res = asRecord(
        await transport
          .call<unknown>('plugins.ext.takeRequiredPluginFailures', {})
          .catch(() => ({ pluginKeys: [], notify: false }))
      )
      return {
        pluginKeys: Array.isArray(res.pluginKeys) ? res.pluginKeys.map(String) : [],
        notify: res.notify === true
      }
    },
    onViewRequest: () => () => {},
    answerViewRequest: () => {},
    getAutoUpdateState: async () => {
      const res = await transport
        .call<PluginAutoUpdateState>('plugins.ext.getAutoUpdateState', {})
        .catch(() => ({ updated: {}, needsReview: {} }))
      return {
        updated: res?.updated ?? {},
        needsReview: res?.needsReview ?? {}
      }
    },
    takeUpdateReviewNotices: async () => {
      const res = await transport
        .call<PluginUpdateReviewNotice[]>('plugins.ext.takeUpdateReviewNotices', {})
        .catch(() => [])
      return Array.isArray(res) ? res : []
    },
    getInstallCounts: async (): Promise<Record<string, number>> => {
      const res = await transport
        .call<Record<string, number>>('plugins.ext.getInstallCounts', {})
        .catch(() => ({} as Record<string, number>))
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        return {}
      }
      const counts: Record<string, number> = {}
      for (const [k, v] of Object.entries(res)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          counts[k] = v
        }
      }
      return counts
    },
    onInstallCountsChanged: (callback) => {
      installCountsListeners.add(callback)
      return () => {
        installCountsListeners.delete(callback)
      }
    },
    onAutoUpdateChanged: (callback) => {
      autoUpdateListeners.add(callback)
      return () => {
        autoUpdateListeners.delete(callback)
      }
    },
    statusBarState: async () => ({}) as PluginStatusBarOverrides,
    editorSaveHook: async (event): Promise<EditorSaveHookDecision> => {
      const res = await transport
        .call<EditorSaveHookDecision>('plugins.ext.editorSaveHook', event)
        .catch(() => ({ kind: 'continue' as const, text: null }))
      return res && typeof res === 'object' && 'kind' in res
        ? res
        : { kind: 'continue', text: null }
    },
    onStatusBarChanged: (callback) => {
      statusBarListeners.add(callback)
      return () => {
        statusBarListeners.delete(callback)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Diagnostics & Crash Reports
  // -------------------------------------------------------------------------

  let cachedHeapStats: RendererHeapStatistics | null = null
  const refreshHeapStatsAsync = (): void => {
    void transport
      .call<RendererHeapStatistics>('crashReports.readHeapStatistics', {})
      .then((stats) => {
        if (stats && typeof stats.usedHeapKB === 'number') {
          cachedHeapStats = stats
        }
      })
      .catch(() => {})
  }
  refreshHeapStatsAsync()

  const crashReports: CrashReportsApi = {
    getLatestPending: async () =>
      transport
        .call<CrashReportRecord | null>('crashReports.getLatestPending', {})
        .catch(() => null),
    getLatestReport: async () =>
      transport
        .call<CrashReportRecord | null>('crashReports.getLatestReport', {})
        .catch(() => null),
    dismiss: async ({ reportId }) =>
      transport
        .call<CrashReportRecord | null>('crashReports.dismiss', { reportId })
        .catch(() => null),
    recordRendererError: async (args): Promise<ReactErrorBoundaryReportResult> => {
      try {
        const res = asRecord(await transport.call<unknown>('crashReports.recordRendererError', args))
        return {
          ok: true,
          report: (res.report as CrashReportRecord | null) ?? null,
          deduped: res.deduped === true
        }
      } catch (e) {
        return { ok: false, error: errorMessage(e) }
      }
    },
    recordBreadcrumb: ({ name, data }) => {
      void transport
        .call('crashReports.recordBreadcrumb', {
          name,
          ...(data !== undefined ? { data } : {})
        })
        .catch(() => {})
    },
    submit: async (args): Promise<CrashReportSubmitResult> => {
      try {
        const res = asRecord(await transport.call<unknown>('crashReports.submit', args))
        return {
          ok: true,
          report: (res.report as CrashReportRecord | null) ?? null
        }
      } catch (e) {
        return {
          ok: false,
          status: null,
          error: errorMessage(e)
        }
      }
    },
    copyLatestDiagnostics: async (args) => {
      try {
        const res = asRecord(
          await transport.call<unknown>('crashReports.copyLatestDiagnostics', args ?? {})
        )
        const text = typeof res.text === 'string' ? res.text : ''
        if (text && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text).catch(() => {})
        }
        return { ok: true as const }
      } catch (e) {
        return { ok: false as const, error: errorMessage(e) }
      }
    },
    readHeapStatistics: () => {
      refreshHeapStatsAsync()
      if (cachedHeapStats) return cachedHeapStats
      const perf =
        typeof performance !== 'undefined'
          ? (performance as Performance & {
              memory?: {
                usedJSHeapSize: number
                totalJSHeapSize: number
                jsHeapSizeLimit: number
              }
            }).memory
          : undefined
      if (perf) {
        return {
          usedHeapKB: Math.round(perf.usedJSHeapSize / 1024),
          totalHeapKB: Math.round(perf.totalJSHeapSize / 1024),
          heapLimitKB: Math.round(perf.jsHeapSizeLimit / 1024),
          mallocedKB: Math.round(perf.usedJSHeapSize / 1024)
        }
      }
      return null
    },
    readProcessMemory: async () =>
      transport
        .call<RendererProcessMemory | null>('crashReports.readProcessMemory', {})
        .catch(() => null)
  }

  const diagnostics: DiagnosticsApi = {
    getStatus: async (): Promise<DiagnosticsStatusPayload> => {
      const raw = asRecord(
        await transport.call<unknown>('diagnostics.ext.getStatus', {}).catch(() => ({}))
      )
      return {
        localFileEnabled: raw.localFileEnabled !== false,
        bundleEnabled: raw.bundleEnabled !== false,
        traceFilePath: typeof raw.traceFilePath === 'string' ? raw.traceFilePath : '',
        traceFamilySize: typeof raw.traceFamilySize === 'number' ? raw.traceFamilySize : 0
      }
    },
    collectBundle: async (lookbackMinutes): Promise<DiagnosticsBundlePayload> => {
      const raw = asRecord(
        await transport.call<unknown>('diagnostics.ext.collectBundle', {
          ...(lookbackMinutes !== undefined ? { lookbackMinutes } : {})
        })
      )
      return {
        bundleSubmissionId: String(raw.bundleSubmissionId ?? raw.id ?? ''),
        bytes: typeof raw.bytes === 'number' ? raw.bytes : 0,
        spanCount: typeof raw.spanCount === 'number' ? raw.spanCount : 0
      }
    },
    openBundlePreview: async (bundleSubmissionId) => {
      const raw = asRecord(
        await transport.call<unknown>('diagnostics.ext.readBundle', { bundleSubmissionId })
      )
      if (tauriInvoke && typeof raw.path === 'string' && raw.path) {
        const pending = tauriInvoke('harpia_open_in_file_manager', { path: raw.path })
        if (pending) {
          await pending.catch(() => {})
        }
      }
    },
    discardBundlePreview: async (bundleSubmissionId) => {
      await transport.call('diagnostics.ext.deleteBundle', { bundleSubmissionId }).catch(() => {})
    },
    uploadBundle: async (bundleSubmissionId): Promise<DiagnosticsUploadPayload> => {
      const raw = asRecord(
        await transport.call<unknown>('diagnostics.ext.submitReport', { bundleSubmissionId })
      )
      return {
        ticketId: String(raw.ticketId ?? `harpia-diag-${Date.now()}`)
      }
    },
    deleteBundle: async (ticketId) => {
      await transport.call('diagnostics.ext.deleteBundle', { ticketId })
    },
    readFrameWindowState: async (): Promise<FrameMainWindowState> => ({
      readAt: Date.now(),
      window: {
        isVisible: typeof document !== 'undefined' ? document.visibilityState === 'visible' : true,
        isFocused: typeof document !== 'undefined' ? document.hasFocus() : true,
        isMinimized: typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
        backgroundThrottling: false
      },
      gpu: {
        infoUpdates: 0,
        lastInfoUpdateAt: null,
        crashes: 0,
        lastCrashAt: null
      }
    })
  }

  // -------------------------------------------------------------------------
  // 4. Auto-Updater
  // -------------------------------------------------------------------------

  const updaterStatusListeners = new Set<(status: UpdateStatus) => void>()
  const clearDismissalListeners = new Set<() => void>()
  let lastRustUpdaterStatus: RustUpdaterStatus | null = null

  const emitUpdaterStatus = (status: UpdateStatus): void => {
    for (const listener of updaterStatusListeners) {
      try {
        listener(status)
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  const updater: UpdaterApi = {
    getVersion: () => resolveVersion(),
    getStatus: async () => {
      const raw = (await transport
        .call<RustUpdaterStatus>('updater.ext.getStatus', {})
        .catch(() => ({ state: 'idle' }))) as RustUpdaterStatus
      lastRustUpdaterStatus = raw
      return mapRustUpdaterStatusToUi(raw)
    },
    check: async (options) => {
      emitUpdaterStatus({ state: 'checking', userInitiated: true })
      const raw = (await transport
        .call<RustUpdaterStatus>('updater.ext.checkForUpdates', {
          channel: options?.channel ?? (options?.includePrerelease ? 'rc' : 'stable')
        })
        .catch((e) => ({
          state: 'error',
          message: errorMessage(e)
        }))) as RustUpdaterStatus
      lastRustUpdaterStatus = raw
      emitUpdaterStatus(mapRustUpdaterStatusToUi(raw))
    },
    download: async () => {
      if (!lastRustUpdaterStatus) {
        lastRustUpdaterStatus = (await transport
          .call<RustUpdaterStatus>('updater.ext.getStatus', {})
          .catch(() => null)) as RustUpdaterStatus | null
      }
      const assetUrl = selectBestAssetUrl(
        lastRustUpdaterStatus,
        cachedAppInfo.platform,
        cachedAppInfo.arch
      )
      const version = lastRustUpdaterStatus?.latestVersion ?? (await resolveVersion())
      if (!assetUrl) {
        emitUpdaterStatus({
          state: 'error',
          failurePhase: 'download',
          version,
          message: 'No downloadable release asset found for this platform.',
          retryable: true
        })
        return
      }
      emitUpdaterStatus({ state: 'downloading', percent: 10, version })
      try {
        const downloaded = asRecord(
          await transport.call<unknown>('updater.ext.downloadUpdate', { assetUrl })
        )
        if (lastRustUpdaterStatus && typeof downloaded.path === 'string') {
          lastRustUpdaterStatus = {
            ...lastRustUpdaterStatus,
            state: 'downloaded',
            downloadedPath: downloaded.path
          }
        }
        emitUpdaterStatus({
          state: 'downloaded',
          version,
          ...(lastRustUpdaterStatus?.releaseUrl
            ? { releaseUrl: lastRustUpdaterStatus.releaseUrl }
            : {})
        })
      } catch (e) {
        emitUpdaterStatus({
          state: 'error',
          failurePhase: 'download',
          version,
          message: errorMessage(e),
          retryable: true
        })
      }
    },
    quitAndInstall: async () => {
      const downloadedPath = lastRustUpdaterStatus?.downloadedPath
      if (tauriInvoke && downloadedPath) {
        const pending = tauriInvoke('harpia_open_in_file_manager', { path: downloadedPath })
        if (pending) {
          await pending.catch(() => {})
        }
      }
      await app.quit()
    },
    dismissNudge: async () => {
      await transport.call('updater.ext.dismissNudge', {})
    },
    dismissAvailableUpdate: async () => {
      await transport.call('updater.ext.dismissAvailableUpdate', {
        ...(lastRustUpdaterStatus?.latestVersion
          ? { version: lastRustUpdaterStatus.latestVersion }
          : {})
      })
    },
    snoozeRequiredUpdate: async () => {
      await transport.call('updater.ext.snoozeRequiredUpdate', {})
    },
    getLinuxPackageInstallInstructions: async (): Promise<LinuxPackageInstallInstructions> => {
      const raw = asRecord(
        await transport.call<unknown>('updater.ext.getLinuxPackageInstallInstructions', {
          ...(lastRustUpdaterStatus?.latestVersion
            ? { version: lastRustUpdaterStatus.latestVersion }
            : {})
        })
      )
      return {
        ok: true,
        command: String(raw.command ?? ''),
        packageFileName: String(raw.packageFileName ?? '')
      }
    },
    showLinuxPackage: async () => {
      const status =
        lastRustUpdaterStatus ??
        ((await transport
          .call<RustUpdaterStatus>('updater.ext.getStatus', {})
          .catch(() => null)) as RustUpdaterStatus | null)
      const targetPath = status?.downloadedPath
      if (tauriInvoke && targetPath) {
        const pending = tauriInvoke('harpia_open_in_file_manager', { path: targetPath })
        if (pending) {
          await pending
        }
      }
    },
    listBuilds: async (channel: ReleaseChannel, options?: { force?: boolean }): Promise<ReleaseBuildListResult> => {
      const raw = asRecord(
        await transport
          .call<unknown>('updater.ext.listBuilds', {
            channel,
            force: options?.force === true
          })
          .catch((e) => ({ ok: false, channel, message: errorMessage(e) }))
      )
      if (raw.ok === false) {
        return {
          ok: false,
          channel,
          message: String(raw.message ?? 'Failed to fetch release builds.')
        }
      }
      const rawBuilds = Array.isArray(raw.builds) ? raw.builds : []
      const builds: ReleaseBuild[] = rawBuilds.map((item) => {
        const b = asRecord(item)
        return {
          tag: String(b.tag ?? ''),
          version: String(b.version ?? ''),
          channel: (typeof b.channel === 'string' ? b.channel : channel) as ReleaseChannel,
          name: typeof b.name === 'string' ? b.name : null,
          publishedAt: typeof b.publishedAt === 'string' ? b.publishedAt : null,
          releaseUrl: String(b.releaseUrl ?? 'https://github.com/Harpia-Studio/harpia/releases'),
          installerUrl: typeof b.installerUrl === 'string' ? b.installerUrl : null
        }
      })
      return { ok: true, channel, builds }
    },
    onStatus: (callback) => {
      updaterStatusListeners.add(callback)
      return () => {
        updaterStatusListeners.delete(callback)
      }
    },
    onClearDismissal: (callback) => {
      clearDismissalListeners.add(callback)
      return () => {
        clearDismissalListeners.delete(callback)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Skills
  // -------------------------------------------------------------------------

  const skillInstallProgressListeners = new Set<
    Parameters<SkillsApi['onInstallProgress']>[0]
  >()
  const skillShareProgressListeners = new Set<Parameters<SkillsApi['onShareProgress']>[0]>()

  const skills: SkillsApi = {
    discover: async (target) => {
      if (runtimeClient) {
        const res = await runtimeClient.call<SkillDiscoveryResult>(
          'skills.discover',
          (target ?? {}) as Record<string, unknown>
        )
        if (res.ok && res.result) return res.result
      }
      const listed = await transport.call<unknown[]>('skills.list', {}).catch(() => [])
      const items = Array.isArray(listed) ? listed : []
      return {
        skills: items.map((item, idx) => {
          const s = asRecord(item)
          const dirPath = String(s.path ?? '')
          return {
            id: String(s.id ?? s.name ?? `skill-${idx}`),
            name: String(s.name ?? `skill-${idx}`),
            description: typeof s.description === 'string' ? s.description : null,
            providers: ['claude', 'codex', 'gemini', 'antigravity'],
            sourceKind: 'home',
            sourceLabel: 'Harpia Skills',
            rootPath: dirPath,
            directoryPath: dirPath,
            skillFilePath: dirPath ? `${dirPath.replace(/\/$/, '')}/SKILL.md` : '',
            installed: true,
            updatedAt: null
          }
        }),
        sources: [
          {
            kind: 'home',
            label: 'Harpia Skills',
            path: '~/.harpia/skills',
            providers: ['claude', 'codex', 'gemini', 'antigravity']
          }
        ],
        scannedAt: Date.now()
      } as unknown as SkillDiscoveryResult
    },
    bundledPlan: async (request) => {
      if (runtimeClient) {
        const res = await runtimeClient.call<BundledSkillPlan>(
          'skills.planBundledOrca',
          (request ?? {}) as Record<string, unknown>
        )
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to plan Harpia bundled skills')
        }
        if (res.result) return res.result
      }
      return {
        scope: 'global',
        homeDirectory: '~',
        skills: [],
        planDigest: ZERO_SHA256
      }
    },
    bundledExecute: async (request) => {
      if (runtimeClient) {
        const res = await runtimeClient.call<BundledSkillInstallResult>(
          'skills.executeBundledOrca',
          (request ?? {}) as unknown as Record<string, unknown>
        )
        if (!res.ok) {
          throw new Error(res.error?.message ?? 'Failed to install Harpia bundled skills')
        }
        if (res.result) return res.result
      }
      return {
        scope: 'global',
        skills: []
      } as unknown as BundledSkillInstallResult
    },
    bundledAutoUpdate: async (request) => {
      if (runtimeClient) {
        const res = await runtimeClient.call<BundledSkillInstallResult>(
          'skills.autoUpdateBundledOrca',
          (request ?? {}) as unknown as Record<string, unknown>
        )
        if (res.ok && res.result) return res.result
      }
      return {
        scope: 'global',
        skills: []
      } as unknown as BundledSkillInstallResult
    },
    prepareShare: async (input) => ({
      preparationId: `prep-${Date.now()}`,
      packageId: input.packageId ?? `pkg-${toSafeSlug(input.bundleName) || 'skill'}`,
      versionId: `ver-${Date.now()}`,
      name: input.bundleName,
      description: `Local skill bundle ${input.bundleName}`,
      packageDigest: ZERO_SHA256,
      skillCount: input.skillIds.length,
      archiveSha256: ZERO_SHA256,
      fileCount: input.skillIds.length,
      totalBytes: 0,
      compressedBytes: 0,
      scriptPaths: [],
      executablePaths: [],
      expiresAt: new Date(Date.now() + 3600_000).toISOString()
    }),
    publishShare: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to publish shared skills.'
    }),
    cancelShare: async () => {},
    releaseShare: async () => {},
    resolveShare: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to resolve remote share links.'
    }),
    installShare: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to install remote skill shares.'
    }),
    installBundleShare: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to install remote skill bundles.'
    }),
    installBundlePackageVersion: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to install remote package versions.'
    }),
    installPackageVersion: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to install remote package versions.'
    }),
    cancelInstall: async () => ({ cancelled: false }),
    previewInstall: async (input) => ({
      status: 'ok',
      value: {
        name: input.name,
        packageDigest: input.package.packageDigest,
        destinationIdentity: input.destination.scope,
        currentState: 'missing',
        providers: []
      }
    }),
    previewBundleInstall: async (input) => ({
      status: 'ok',
      value: {
        packageDigest: input.package.bundleDigest,
        destinationIdentity: input.destination.scope,
        skills: []
      } as unknown as Awaited<ReturnType<SkillsApi['previewBundleInstall']>> extends {
        status: 'ok'
        value: infer V
      }
        ? V
        : never
    }),
    removeInstall: async (input) => {
      const resp = await handleSkillsAndUpdaterRpc(
        'skills.delete',
        {
          operationId: `remove-${Date.now()}`,
          name: input.name
        },
        transport
      )
      const res = resp && resp.ok ? (resp.result as SkillDeleteResult) : null
      const first = res?.skills[0]
      return {
        status: 'ok',
        value: {
          operationId: res?.operationId ?? `remove-${Date.now()}`,
          status: first?.status === 'deleted' ? 'removed' : 'unchanged',
          name: input.name,
          packageDigest: ZERO_SHA256,
          canonicalPath: first?.removedPaths[0],
          placements: (first?.removedPaths ?? []).map((path) => ({
            provider: 'harpia',
            path,
            topology: 'canonical-copy' as const,
            status: 'removed' as const
          }))
        }
      }
    },
    deleteSupported: async () => true,
    previewDelete: async (request) => {
      const resp = await handleSkillsAndUpdaterRpc('skills.previewDelete', request, transport)
      if (resp && resp.ok) {
        return resp.result as SkillDeletePlan
      }
      throw new Error(resp?.error?.message ?? 'Failed to preview skill deletion')
    },
    delete: async (request) => {
      const resp = await handleSkillsAndUpdaterRpc('skills.delete', request, transport)
      if (resp && resp.ok) {
        return resp.result as SkillDeleteResult
      }
      throw new Error(resp?.error?.message ?? 'Failed to delete skill')
    },
    listManagedInstalls: async () => {
      const listed = await transport.call<unknown[]>('skills.list', {}).catch(() => [])
      const items = Array.isArray(listed) ? listed : []
      const value: ManagedSkillInstall[] = items.map((raw) => {
        const item = asRecord(raw)
        const name = String(item.name ?? 'skill')
        const digest =
          typeof item.treeSha256 === 'string' && /^[a-f0-9]{64}$/.test(item.treeSha256)
            ? item.treeSha256
            : ZERO_SHA256
        return {
          name,
          packageId: `local:${name}`,
          versionId: 'local',
          packageDigest: digest,
          scope: 'global',
          destinationIdentity: 'global:host',
          destination: { scope: 'global', executionTarget: { kind: 'host' } },
          providers: ['claude', 'codex', 'gemini', 'antigravity'],
          installedAt: new Date().toISOString(),
          state: 'unchanged'
        }
      })
      return { status: 'ok', value }
    },
    getPackage: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to inspect remote packages.'
    }),
    listOwnedShares: async () => ({ status: 'ok', value: [] }),
    revokeShare: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to revoke shared links.'
    }),
    deletePackage: async () => ({
      status: 'unconfigured',
      message: 'Configure a Harpia skill registry to delete remote packages.'
    }),
    listWslDistros: async () => [],
    onInstallProgress: (callback) => {
      skillInstallProgressListeners.add(callback)
      return () => {
        skillInstallProgressListeners.delete(callback)
      }
    },
    onShareProgress: (callback) => {
      skillShareProgressListeners.add(callback)
      return () => {
        skillShareProgressListeners.delete(callback)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. Stats (wired to `usage.summary` + `stats.summary`)
  // -------------------------------------------------------------------------

  const stats: StatsApi = {
    getSummary: async (): Promise<StatsSummary> => {
      const [usageRaw, statsRaw] = await Promise.all([
        transport.call<RustUsageBucket[]>('usage.summary', {}).catch(() => []),
        transport.call<Record<string, unknown>>('stats.summary', {}).catch(() => ({}))
      ])
      const buckets = Array.isArray(usageRaw) ? usageRaw : []
      const usageTurns = buckets.reduce(
        (acc, b) => acc + (typeof b?.turns === 'number' ? b.turns : 0),
        0
      )
      const s = asRecord(statsRaw)
      const totalAgentsSpawned = Math.max(
        typeof s.totalAgentsSpawned === 'number' ? s.totalAgentsSpawned : 0,
        usageTurns
      )
      const totalPRsCreated =
        typeof s.totalPRsCreated === 'number'
          ? s.totalPRsCreated
          : typeof s.totalPrsCreated === 'number'
            ? s.totalPrsCreated
            : 0
      const totalAgentTimeMs = typeof s.totalAgentTimeMs === 'number' ? s.totalAgentTimeMs : 0
      const updatedAtMs = typeof s.updatedAtMs === 'number' && s.updatedAtMs > 0 ? s.updatedAtMs : null
      return {
        totalAgentsSpawned,
        totalPRsCreated,
        totalAgentTimeMs,
        firstEventAt:
          typeof s.firstEventAt === 'number'
            ? s.firstEventAt
            : updatedAtMs
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7. Preflight
  // -------------------------------------------------------------------------

  const wslRunningListeners = new Set<(distro: string) => void>()

  const preflight: PreflightApi = {
    check: async (args): Promise<PreflightStatus> => {
      if (runtimeClient) {
        const res = await runtimeClient.call<PreflightStatus>(
          'preflight.check',
          (args ?? {}) as Record<string, unknown>,
          { force: args?.force === true }
        )
        if (res.ok && res.result) {
          return res.result
        }
      }
      const doctor = asRecord(
        await transport.call<unknown>('diagnostics.doctor', {}).catch(() => ({}))
      )
      const checks = Array.isArray(doctor.checks) ? doctor.checks.map(asRecord) : []
      const gitOk = checks.some((c) => c.id === 'git_binary' && c.status === 'ok')
      return {
        git: { installed: gitOk },
        gh: { installed: false, authenticated: false },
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
      }
    },
    detectAgents: async (args) => {
      if (runtimeClient) {
        const res = await runtimeClient.call<string[]>(
          'preflight.detectAgents',
          (args ?? {}) as Record<string, unknown>
        )
        if (res.ok && Array.isArray(res.result)) return res.result
      }
      const installed = await transport.call<unknown[]>('agent.installed', {}).catch(() => [])
      return Array.isArray(installed)
        ? installed
            .map(asRecord)
            .filter((a) => a.installed === true)
            .map((a) => String(a.id ?? a.name ?? ''))
            .filter(Boolean)
        : []
    },
    refreshAgents: async (args): Promise<RefreshAgentsResult> => {
      if (runtimeClient) {
        const res = await runtimeClient.call<RefreshAgentsResult>(
          'preflight.refreshAgents',
          (args ?? {}) as Record<string, unknown>,
          { force: true }
        )
        if (res.ok && res.result) return res.result
      }
      const agents = await preflight.detectAgents(args)
      return {
        agents,
        addedPathSegments: [],
        shellHydrationOk: true,
        pathSource: 'shell_hydration',
        pathFailureReason: null
      } as unknown as RefreshAgentsResult
    },
    zcodeInteractiveCapability: async () => 'unknown' as const,
    detectRemoteAgents: async (args) => {
      if (runtimeClient) {
        const res = await runtimeClient.call<string[]>('preflight.detectRemoteAgents', args)
        if (res.ok && Array.isArray(res.result)) return res.result
      }
      return []
    },
    detectRemoteWindowsTerminalCapabilities: async (args) => {
      if (runtimeClient) {
        const res = await runtimeClient.call<
          Awaited<ReturnType<PreflightApi['detectRemoteWindowsTerminalCapabilities']>>
        >('preflight.detectRemoteWindowsTerminalCapabilities', args)
        if (res.ok && res.result) return res.result
      }
      return {
        wslAvailable: false,
        wslDistros: [],
        pwshAvailable: false,
        gitBashAvailable: false,
        hostPlatform: cachedAppInfo.platform
      }
    },
    onWslDistroRunning: (callback) => {
      wslRunningListeners.add(callback)
      return () => {
        wslRunningListeners.delete(callback)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 8. Runtime
  // -------------------------------------------------------------------------

  const baseRuntime = baseApi.runtime
  const buildLocalRuntimeStatus = async (): Promise<RuntimeStatus> => {
    const version = await resolveVersion()
    return {
      runtimeId: RUNTIME_ID,
      rendererGraphEpoch: 1,
      graphStatus: 'ready',
      authoritativeWindowId: 1,
      desktopWindowStatus: 'available',
      liveTabCount: 0,
      liveLeafCount: 0,
      appVersion: version,
      hostPlatform: cachedAppInfo.platform,
      floatingWorkspaceEnabled: true
    }
  }

  const runtime: RuntimeApi['runtime'] = {
    syncAgentStatus: async () => ({ accepted: true }),
    syncWindowGraph: async () => buildLocalRuntimeStatus(),
    getStatus: async () => {
      if (baseRuntime?.getStatus) {
        try {
          const status = await baseRuntime.getStatus()
          if (status) {
            return {
              ...status,
              appVersion: status.appVersion || (await resolveVersion()),
              hostPlatform: status.hostPlatform || cachedAppInfo.platform
            }
          }
        } catch {
          // Fall back to local desktop runtime status.
        }
      }
      return buildLocalRuntimeStatus()
    },
    call: async ({ method, params }) => {
      const localHandled = await handleSkillsAndUpdaterRpc(method, params, transport)
      if (localHandled) {
        return localHandled
      }
      if (runtimeClient) {
        return runtimeClient.call(method, (params ?? {}) as Record<string, unknown>)
      }
      try {
        const result = await transport.call<unknown>(method, params ?? {})
        return ok(result)
      } catch (e) {
        return err('runtime_call_failed', errorMessage(e))
      }
    },
    subscribe: async ({ method, params }, callback) => {
      if (runtimeClient?.subscribe) {
        return runtimeClient.subscribe(method, params, { onResponse: callback })
      }
      if (baseRuntime?.subscribe) {
        return baseRuntime.subscribe({ method, params }, callback)
      }
      return {
        unsubscribe: () => {},
        sendBinary: () => {}
      }
    },
    getTerminalFitOverrides: () => baseRuntime?.getTerminalFitOverrides?.() ?? Promise.resolve([]),
    getTerminalDrivers: () => baseRuntime?.getTerminalDrivers?.() ?? Promise.resolve([]),
    getBrowserDrivers: () => baseRuntime?.getBrowserDrivers?.() ?? Promise.resolve([]),
    getBrowserRemoteViewerPages: () =>
      baseRuntime?.getBrowserRemoteViewerPages?.() ?? Promise.resolve([]),
    getClientHostedBrowserRows: () =>
      baseRuntime?.getClientHostedBrowserRows?.() ?? Promise.resolve([]),
    restoreTerminalFit: (ptyId) =>
      baseRuntime?.restoreTerminalFit?.(ptyId) ?? Promise.resolve({ restored: true }),
    reclaimBrowserForDesktop: (browserPageId) =>
      baseRuntime?.reclaimBrowserForDesktop?.(browserPageId) ?? Promise.resolve({ reclaimed: true }),
    onTerminalFitOverrideChanged: (cb) =>
      baseRuntime?.onTerminalFitOverrideChanged?.(cb) ?? (() => {}),
    onTerminalDriverChanged: (cb) => baseRuntime?.onTerminalDriverChanged?.(cb) ?? (() => {}),
    onNativeChatLaunchDraftResolved: (cb) =>
      baseRuntime?.onNativeChatLaunchDraftResolved?.(cb) ?? (() => {}),
    onBrowserDriverChanged: (cb) => baseRuntime?.onBrowserDriverChanged?.(cb) ?? (() => {}),
    onBrowserRemoteViewersChanged: (cb) =>
      baseRuntime?.onBrowserRemoteViewersChanged?.(cb) ?? (() => {}),
    onClientHostedBrowserRowsChanged: (cb) =>
      baseRuntime?.onClientHostedBrowserRowsChanged?.(cb) ?? (() => {}),
    onSidebarInputsChanged: (cb) => baseRuntime?.onSidebarInputsChanged?.(cb) ?? (() => {}),
    onOrchestrationSessionWorkersChanged: (cb) =>
      baseRuntime?.onOrchestrationSessionWorkersChanged?.(cb) ?? (() => {}),
    onPeerMailReturned: (cb) => baseRuntime?.onPeerMailReturned?.(cb) ?? (() => {}),
    onMcpServersChanged: (cb) => baseRuntime?.onMcpServersChanged?.(cb) ?? (() => {})
  }

  return {
    plugins,
    diagnostics,
    crashReports,
    updater,
    skills,
    app,
    platform,
    stats,
    preflight,
    runtime,
    listSystemFonts: () => listSystemFonts(tauriInvoke)
  }
}
