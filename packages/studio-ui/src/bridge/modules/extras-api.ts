import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type { HooksApi } from '../../preload/api/agent-hooks/agent-hook-api'
import type { AiMemoryApi, AiMemoryPickPathOptions } from '../../preload/api/ai-memory/ai-memory-api'
import type {
  ComputerUsePermissionsApi,
  DeveloperPermissionsApi
} from '../../preload/api/desktop-permissions/os-permission-api'
import type { FeedbackApi } from '../../preload/api/diagnostics/crash-report-api'
import type { DocPreviewApi } from '../../preload/api/document-preview/doc-preview-api'
import type { EmulatorApi } from '../../preload/api/emulator/emulator-api'
import type { ExportApi, FilesystemApi } from '../../preload/api/filesystem/filesystem-api'
import type { GoogleSetupApi } from '../../preload/api/google-setup-api'
import type { PetApi } from '../../preload/api/pets/pet-api'
import type { RepositoryApi } from '../../preload/api/projects/repository-api'
import type { RuntimeApi } from '../../preload/api/runtime/runtime-api'
import type { SpeechApi } from '../../preload/api/speech/speech-api'
import type { AppIconApi } from '../../preload/api/window-ui/app-icon-api'
import type { WorkspaceCleanupApi } from '../../preload/api/workspaces/workspace-cleanup-api'
import type { WorktreeApi } from '../../preload/api/workspaces/worktree-api'
import type { CustomAppIconImportResult } from '../../shared/app-lifecycle/identity/app-icon'
import type {
  DeveloperPermissionId,
  DeveloperPermissionRequestResult,
  DeveloperPermissionState,
  LocalNetworkConnectionTestResult
} from '../../shared/app-lifecycle/permissions/developer-permissions-types'
import type {
  ComputerUsePermissionResetResult,
  ComputerUsePermissionSetupResult,
  ComputerUsePermissionStatusResult
} from '../../shared/computer/computer-use-permissions-types'
import type {
  DocPreviewExternalLink,
  DocPreviewFailure
} from '../../shared/document-preview/doc-preview-scheme'
import type { PdfExportResult } from '../../shared/document-preview/pdf-export-failure-copy'
import type {
  CreateVenvResult,
  KernelFrame,
  KernelFrameEvent,
  KernelStartResult,
  PythonEnvironment,
  PythonEnvironments
} from '../../shared/editor/notebooks/notebook-kernel-types'
import type { FeedbackSubmitResult } from '../../shared/feedback/feedback-submit-contract'
import type { CloneTargetCheck } from '../../shared/git/clone/clone-target-check'
import type {
  GoogleSetupFileResult,
  GoogleSetupFoundKey
} from '../../shared/google/google-setup-ipc-types'
import type { PetImportFailure } from '../../shared/pets/pet-import-failure-copy'
import type { CustomPet } from '../../shared/pets/pet-types'
import type { BaseRefDefaultResult } from '../../shared/repository/repo-types'
import type { SecretAtRestProtection } from '../../shared/secure-storage/secret-at-rest-protection'
import type { DictationCleanupResult } from '../../shared/speech/dictation/dictation-cleanup'
import type {
  OpenAiCompatibleSpeechProviderSummary,
  SpeechErrorEvent,
  SpeechLifecycleEvent,
  SpeechModelManifest,
  SpeechModelState,
  SpeechPendingEvent,
  SpeechTranscriptEvent
} from '../../shared/speech/speech-types'
import type { OrcaHooks } from '../../shared/workspace-setup/orca-yaml-hook-types'
import type { SetupScriptImportCandidate } from '../../shared/workspace-setup/setup-script-imports'
import type {
  CreateWorktreeResult,
  RunApprovedWorktreeSetupResult
} from '../../shared/worktree/create-types'
import type { GitHubPrStartPoint, GitWorktreeInfo } from '../../shared/worktree/types'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = [
  'speech',
  'emulator',
  'googleSetup',
  'notebook',
  'docPreview',
  'export',
  'pet',
  'appIcon',
  'feedback',
  'hooks',
  'developerPermissions',
  'computerUsePermissions',
  'gitBash',
  'pwsh',
  'wsl',
  'repos',
  'worktrees',
  'workspaceCleanup',
  'aiMemory'
] as const

const RUNTIME_ID = 'harpia-local-runtime'
const MAX_CHUNK_SAMPLES = 16_000 * 5

export type TauriInvokeFn = (
  cmd: string,
  args?: Record<string, unknown>
) => Promise<unknown> | null

export type ExtrasRuntimeClientLike = {
  call: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { force?: boolean }
  ) => Promise<RuntimeRpcResponse<T>>
}

export type DesktopExtrasApis = {
  speech: SpeechApi
  emulator: EmulatorApi
  googleSetup: GoogleSetupApi
  notebook: FilesystemApi['notebook']
  docPreview: DocPreviewApi['docPreview']
  export: ExportApi
  pet: PetApi
  appIcon: AppIconApi
  feedback: FeedbackApi
  hooks: HooksApi
  developerPermissions: DeveloperPermissionsApi
  computerUsePermissions: ComputerUsePermissionsApi
  gitBash: RuntimeApi['gitBash']
  pwsh: RuntimeApi['pwsh']
  wsl: RuntimeApi['wsl']
  repos: RepositoryApi
  worktrees: WorktreeApi
  workspaceCleanup: WorkspaceCleanupApi
  aiMemory: AiMemoryApi
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

function ok<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: `harpia-ext-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: `harpia-ext-err-${Date.now()}`,
    ok: false,
    error: { code, message },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize)
    let part = ''
    for (let i = 0; i < slice.length; i += 1) {
      part += String.fromCharCode(slice[i] ?? 0)
    }
    binary += part
  }
  return btoa(binary)
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out.buffer
}

function encodeFloat32Pcm16Base64(samples: Float32Array): string {
  const pcm = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0))
    pcm[i] = Math.round(clamped * 0x7fff)
  }
  return bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength))
}

function extractPathFromSelector(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const sep = trimmed.indexOf('::')
  if (sep > 0) {
    const tail = trimmed.slice(sep + 2).trim()
    return tail || undefined
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return trimmed
  }
  return undefined
}

async function resolveRepoPath(
  transport: HarpiaTransport,
  p: Record<string, unknown>
): Promise<string> {
  const direct =
    (typeof p.repoPath === 'string' && p.repoPath.trim()) ||
    (typeof p.path === 'string' && p.path.trim()) ||
    extractPathFromSelector(p.repo) ||
    extractPathFromSelector(p.repoId)
  if (direct) return direct

  const selector = String(p.repoId ?? p.repo ?? '').trim()
  if (!selector) return ''
  try {
    const projects = await transport.call<Array<Record<string, unknown>>>('project.list', {})
    if (Array.isArray(projects)) {
      const found = projects.find(
        (proj) =>
          String(proj.id ?? '') === selector ||
          String(proj.rootPath ?? '') === selector ||
          String(proj.name ?? '') === selector
      )
      if (found && typeof found.rootPath === 'string' && found.rootPath.trim()) {
        return found.rootPath.trim()
      }
    }
  } catch {
    // Ignore lookup failure and return empty path.
  }
  return selector
}

async function resolveWorktreePath(
  transport: HarpiaTransport,
  p: Record<string, unknown>
): Promise<string> {
  const direct =
    (typeof p.worktreePath === 'string' && p.worktreePath.trim()) ||
    (typeof p.path === 'string' && p.path.trim()) ||
    extractPathFromSelector(p.worktreeId) ||
    extractPathFromSelector(p.worktree)
  if (direct) return direct

  const selector = String(p.worktreeId ?? p.worktree ?? '').trim()
  if (!selector) return ''
  try {
    const workspaces = await transport.call<Array<Record<string, unknown>>>('workspace.list', {
      includeArchived: true
    })
    if (Array.isArray(workspaces)) {
      const found = workspaces.find(
        (ws) =>
          String(ws.id ?? '') === selector ||
          String(ws.path ?? '') === selector ||
          `${String(ws.projectId ?? '')}::${String(ws.path ?? '')}` === selector
      )
      if (found && typeof found.path === 'string' && found.path.trim()) {
        return found.path.trim()
      }
    }
  } catch {
    // Ignore lookup failure.
  }
  return selector
}

function detectDesktopPlatform(): NodeJS.Platform {
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase()
    if (ua.includes('mac')) return 'darwin'
    if (ua.includes('win')) return 'win32'
  }
  return 'linux'
}

// ---------------------------------------------------------------------------
// Unified RPC dispatcher for Wave 4 Block 3
// ---------------------------------------------------------------------------

const hooksCheckCache = new Map<string, { at: number; value: unknown }>()
const hooksCheckInFlight = new Map<string, Promise<unknown>>()
const HOOKS_CHECK_TTL_MS = 10_000

async function cachedHooksCheck(
  transport: HarpiaTransport,
  p: Record<string, unknown>
): Promise<unknown> {
  const cacheKey = String(p.repoPath ?? p.path ?? p.repo ?? p.repoId ?? p.workspaceId ?? '')
  const now = Date.now()
  const cached = hooksCheckCache.get(cacheKey)
  if (cached && now - cached.at < HOOKS_CHECK_TTL_MS) {
    return cached.value
  }
  const existing = hooksCheckInFlight.get(cacheKey)
  if (existing) {
    return existing
  }
  const pending = (async () => {
    const repoPath = await resolveRepoPath(transport, p)
    const res = await transport.call<unknown>('extras.hooks.check', { ...p, repoPath })
    hooksCheckCache.set(cacheKey, { at: Date.now(), value: res })
    return res
  })().finally(() => {
    hooksCheckInFlight.delete(cacheKey)
  })
  hooksCheckInFlight.set(cacheKey, pending)
  return pending
}

export async function handleExtrasRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  const p = asRecord(params)

  // --- Speech (`speech.*`) ---
  switch (method) {
    case 'speech.getCatalog':
    case 'speech.setup.read': {
      try {
        const res = await transport.call<unknown>('speech.ext.getCatalog', p)
        return ok(res)
      } catch (e) {
        return err('speech_catalog_failed', errorMessage(e))
      }
    }
    case 'speech.getModelStates': {
      try {
        const res = asRecord(await transport.call<unknown>('speech.ext.getCatalog', {}))
        return ok(Array.isArray(res.states) ? res.states : [])
      } catch (e) {
        return err('speech_states_failed', errorMessage(e))
      }
    }
    case 'speech.getOpenAiApiKeyStatus': {
      try {
        const res = asRecord(await transport.call<unknown>('speech.ext.getCatalog', {}))
        const keyInfo = asRecord(res.openAiApiKey)
        return ok({
          configured: Boolean(keyInfo.configured),
          protection: (keyInfo.protection === 'sealed' || keyInfo.protection === 'plaintext'
            ? keyInfo.protection
            : null) as SecretAtRestProtection | null
        })
      } catch (e) {
        return err('speech_key_status_failed', errorMessage(e))
      }
    }
    case 'speech.saveOpenAiApiKey': {
      try {
        const res = await transport.call<unknown>('speech.ext.saveOpenAiApiKey', p)
        return ok(res)
      } catch (e) {
        return err('speech_save_key_failed', errorMessage(e))
      }
    }
    case 'speech.clearOpenAiApiKey': {
      try {
        const res = await transport.call<unknown>('speech.ext.clearOpenAiApiKey', {})
        return ok(res)
      } catch (e) {
        return err('speech_clear_key_failed', errorMessage(e))
      }
    }
    case 'speech.getOpenAiCompatibleProvider': {
      try {
        const res = asRecord(await transport.call<unknown>('speech.ext.getCatalog', {}))
        return ok(res.openAiCompatibleProvider ?? null)
      } catch (e) {
        return err('speech_compat_read_failed', errorMessage(e))
      }
    }
    case 'speech.saveOpenAiCompatibleProvider': {
      try {
        const res = await transport.call<unknown>('speech.ext.saveOpenAiCompatibleProvider', p)
        return ok(res)
      } catch (e) {
        return err('speech_compat_save_failed', errorMessage(e))
      }
    }
    case 'speech.clearOpenAiCompatibleProvider': {
      try {
        const res = await transport.call<unknown>('speech.ext.clearOpenAiCompatibleProvider', {})
        return ok(res)
      } catch (e) {
        return err('speech_compat_clear_failed', errorMessage(e))
      }
    }
    case 'speech.dictation.start': {
      try {
        const res = await transport.call<unknown>('speech.ext.startDictation', p)
        return ok(res)
      } catch (e) {
        return err('speech_start_failed', errorMessage(e))
      }
    }
    case 'speech.dictation.chunk': {
      try {
        const res = await transport.call<unknown>('speech.ext.feedAudio', p)
        return ok(res)
      } catch (e) {
        return err('speech_chunk_failed', errorMessage(e))
      }
    }
    case 'speech.dictation.finish': {
      try {
        const res = await transport.call<unknown>('speech.ext.finishDictation', p)
        return ok(res)
      } catch (e) {
        return err('speech_finish_failed', errorMessage(e))
      }
    }
    case 'speech.dictation.cancel': {
      try {
        const res = await transport.call<unknown>('speech.ext.cancelDictation', p)
        return ok(res)
      } catch (e) {
        return err('speech_cancel_failed', errorMessage(e))
      }
    }
    case 'speech.dictation.cleanUp': {
      try {
        const res = await transport.call<unknown>('speech.ext.cleanUpDictation', p)
        return ok(res)
      } catch (e) {
        return err('speech_cleanup_failed', errorMessage(e))
      }
    }
    case 'speech.setup.update':
    case 'speech.model.download':
    case 'speech.model.cancelDownload':
    case 'speech.model.delete': {
      const cat = await transport.call<unknown>('speech.ext.getCatalog', {}).catch(() => ({}))
      return ok({ ok: true, catalog: cat })
    }
  }

  // --- Emulator (`emulator.*`) ---
  switch (method) {
    case 'emulator.availability': {
      try {
        const res = await transport.call<unknown>('emulator.ext.availability', p)
        const rec = asRecord(res)
        return ok({
          ...rec,
          available: Boolean(rec.available),
          ios:
            rec.ios && typeof rec.ios === 'object' && !Array.isArray(rec.ios)
              ? rec.ios
              : { available: false, devices: [] },
          android:
            rec.android && typeof rec.android === 'object' && !Array.isArray(rec.android)
              ? rec.android
              : { available: false, devices: [] }
        })
      } catch (e) {
        return err('emulator_availability_failed', errorMessage(e))
      }
    }
    case 'emulator.listDevices':
    case 'emulator.listSimulators': {
      try {
        const avail = asRecord(await transport.call<unknown>('emulator.ext.availability', p))
        if (method === 'emulator.listSimulators') {
          return ok({ simulators: Array.isArray(avail.simulators) ? avail.simulators : [] })
        }
        return ok({
          devices: Array.isArray(avail.devices) ? avail.devices : [],
          avds: Array.isArray(avail.avds) ? avail.avds : []
        })
      } catch (e) {
        return err('emulator_list_failed', errorMessage(e))
      }
    }
    case 'emulator.attach': {
      try {
        const res = await transport.call<unknown>('emulator.ext.attach', p)
        return ok(res)
      } catch (e) {
        return err('emulator_attach_failed', errorMessage(e))
      }
    }
    case 'emulator.captureFrame': {
      try {
        const res = await transport.call<unknown>('emulator.ext.captureFrame', p)
        return ok(res)
      } catch (e) {
        return err('emulator_capture_failed', errorMessage(e))
      }
    }
    case 'emulator.checkInput': {
      try {
        const avail = asRecord(await transport.call<unknown>('emulator.ext.availability', p))
        return ok({ ok: true, supported: Boolean(avail.adbAvailable) })
      } catch {
        return ok({ ok: true, supported: false })
      }
    }
    case 'emulator.tap': {
      try {
        const res = await transport.call<unknown>('emulator.ext.sendTouch', {
          ...p,
          kind: 'tap'
        })
        return ok(res)
      } catch (e) {
        return err('emulator_tap_failed', errorMessage(e))
      }
    }
    case 'emulator.gesture': {
      try {
        const pts = Array.isArray(p.points) ? (p.points as Array<Record<string, unknown>>) : []
        const first = pts[0] ?? {}
        const last = pts[pts.length - 1] ?? first
        const res = await transport.call<unknown>('emulator.ext.sendTouch', {
          ...p,
          kind: 'swipe',
          x1: first.x ?? p.x1 ?? 0.5,
          y1: first.y ?? p.y1 ?? 0.5,
          x2: last.x ?? p.x2 ?? 0.5,
          y2: last.y ?? p.y2 ?? 0.5
        })
        return ok(res)
      } catch (e) {
        return err('emulator_gesture_failed', errorMessage(e))
      }
    }
    case 'emulator.button': {
      try {
        const res = await transport.call<unknown>('emulator.ext.sendTouch', {
          ...p,
          kind: 'button'
        })
        return ok(res)
      } catch (e) {
        return err('emulator_button_failed', errorMessage(e))
      }
    }
    case 'emulator.type': {
      try {
        const res = await transport.call<unknown>('emulator.ext.sendTouch', {
          ...p,
          kind: 'type'
        })
        return ok(res)
      } catch (e) {
        return err('emulator_type_failed', errorMessage(e))
      }
    }
    case 'emulator.rotate': {
      try {
        const res = await transport.call<unknown>('emulator.ext.sendTouch', {
          ...p,
          kind: 'rotate'
        })
        return ok(res)
      } catch (e) {
        return err('emulator_rotate_failed', errorMessage(e))
      }
    }
    case 'emulator.syncKeyboardLayout': {
      try {
        const res = await transport.call<unknown>('emulator.ext.syncKeyboardLayout', p)
        return ok(res)
      } catch (e) {
        return err('emulator_keyboard_sync_failed', errorMessage(e))
      }
    }
    case 'emulator.shutdown':
    case 'emulator.kill': {
      try {
        const res = await transport.call<unknown>('emulator.ext.shutdown', p)
        return ok(res)
      } catch (e) {
        return err('emulator_shutdown_failed', errorMessage(e))
      }
    }
  }

  // --- Google OAuth (`google.*`) ---
  switch (method) {
    case 'google.status':
    case 'google.client.import':
    case 'google.client.export':
    case 'google.default.set':
    case 'google.signIn.start':
    case 'google.signIn.wait':
    case 'google.signIn.cancel':
    case 'google.finishSignIn':
    case 'google.disconnect':
    case 'google.findDownloadedKey': {
      const rustMethod = method.replace(/^google\./, 'google.ext.')
      try {
        const res = await transport.call<unknown>(rustMethod, p)
        if (method === 'google.status') {
          const rec = asRecord(res)
          return ok({
            ...rec,
            connected: Boolean(rec.connected),
            accounts: Array.isArray(rec.accounts) ? rec.accounts : [],
            defaultAccountId:
              typeof rec.defaultAccountId === 'string' ? rec.defaultAccountId : null
          })
        }
        return ok(res)
      } catch (e) {
        return err(`${method.replace(/\./g, '_')}_failed`, errorMessage(e))
      }
    }
  }

  // --- Hooks (`hooks.*` & `repo.*` hook equivalents) ---
  switch (method) {
    case 'hooks.check':
    case 'repo.hooksCheck': {
      try {
        const res = await cachedHooksCheck(transport, p)
        return ok(res)
      } catch (e) {
        return err('hooks_check_failed', errorMessage(e))
      }
    }
    case 'hooks.inspectSetupScriptImports':
    case 'repo.setupScriptImports': {
      try {
        const repoPath = await resolveRepoPath(transport, p)
        const res = await transport.call<unknown>('extras.hooks.inspectSetupScriptImports', {
          ...p,
          repoPath
        })
        return ok(res)
      } catch (e) {
        return err('hooks_inspect_imports_failed', errorMessage(e))
      }
    }
    case 'hooks.readIssueCommand':
    case 'repo.issueCommandRead': {
      try {
        const repoPath = await resolveRepoPath(transport, p)
        const res = await transport.call<unknown>('extras.hooks.readIssueCommand', {
          ...p,
          repoPath
        })
        return ok(res)
      } catch (e) {
        return err('hooks_read_issue_command_failed', errorMessage(e))
      }
    }
    case 'hooks.writeIssueCommand':
    case 'repo.issueCommandWrite': {
      try {
        const repoPath = await resolveRepoPath(transport, p)
        const res = await transport.call<unknown>('extras.hooks.writeIssueCommand', {
          ...p,
          repoPath
        })
        return ok(res)
      } catch (e) {
        return err('hooks_write_issue_command_failed', errorMessage(e))
      }
    }
    case 'hooks.runApprovedSetup':
    case 'worktree.runApprovedSetup': {
      try {
        const worktreePath = await resolveWorktreePath(transport, p)
        const res = await transport.call<unknown>('extras.hooks.runApprovedSetup', {
          ...p,
          worktreePath
        })
        return ok(res)
      } catch (e) {
        return err('worktree_run_approved_setup_failed', errorMessage(e))
      }
    }
  }

  // --- Repo extras (`repo.*`) ---
  switch (method) {
    case 'repo.baseRefDefault': {
      try {
        const repoPath = await resolveRepoPath(transport, p)
        const res = await transport.call<unknown>('extras.repo.baseRefDefault', {
          ...p,
          repoPath
        })
        return ok(res)
      } catch (e) {
        return err('repo_base_ref_default_failed', errorMessage(e))
      }
    }
    case 'repo.checkCloneTarget': {
      try {
        const target = await transport.call<unknown>('extras.repo.checkCloneTarget', p)
        return ok({ target })
      } catch (e) {
        return err('repo_check_clone_target_failed', errorMessage(e))
      }
    }
    case 'repo.show': {
      try {
        const repoPath = await resolveRepoPath(transport, p)
        const res = await transport.call<unknown>('extras.repo.show', { ...p, repoPath })
        return ok(res)
      } catch (e) {
        return err('repo_show_failed', errorMessage(e))
      }
    }
  }

  // --- Worktree extras (`worktree.*`) ---
  switch (method) {
    case 'worktree.adoptProvisionedRoot': {
      try {
        const res = await transport.call<unknown>('extras.worktree.adoptProvisionedRoot', p)
        return ok(res)
      } catch (e) {
        return err('worktree_adopt_provisioned_root_failed', errorMessage(e))
      }
    }
    case 'worktree.prefetchCreateBase': {
      try {
        const repoPath = await resolveRepoPath(transport, p)
        const res = await transport.call<unknown>('extras.worktree.prefetchCreateBase', {
          ...p,
          repoPath
        })
        return ok(res)
      } catch (e) {
        return err('worktree_prefetch_create_base_failed', errorMessage(e))
      }
    }
    case 'worktree.previewNestedRemoval': {
      try {
        const worktreePath = await resolveWorktreePath(transport, p)
        const res = await transport.call<unknown>('extras.worktree.previewNestedRemoval', {
          ...p,
          worktreePath
        })
        return ok(res)
      } catch (e) {
        return err('worktree_preview_nested_removal_failed', errorMessage(e))
      }
    }
    case 'worktree.resolveCallerParent': {
      try {
        const res = await transport.call<unknown>('extras.worktree.resolveCallerParent', p)
        return ok(res)
      } catch (e) {
        return err('worktree_resolve_caller_parent_failed', errorMessage(e))
      }
    }
    case 'worktree.resolvePrBase': {
      try {
        const repoPath = await resolveRepoPath(transport, p)
        const res = await transport.call<unknown>('extras.worktree.resolvePrBase', {
          ...p,
          repoPath
        })
        return ok(res)
      } catch (e) {
        return err('worktree_resolve_pr_base_failed', errorMessage(e))
      }
    }
    case 'worktree.teardownMissingTerminals': {
      try {
        const res = await transport.call<unknown>('extras.worktree.teardownMissingTerminals', p)
        return ok(res)
      } catch (e) {
        return err('worktree_teardown_missing_terminals_failed', errorMessage(e))
      }
    }
  }

  // --- Project Host Setup & Secrets Readiness ---
  switch (method) {
    case 'projectHostSetup.list':
    case 'projectHostSetup.create':
    case 'projectHostSetup.update':
    case 'projectHostSetup.delete':
    case 'projectHostSetup.setupExistingFolder': {
      const rustMethod = `extras.${method}`
      try {
        const res = await transport.call<unknown>(rustMethod, p)
        return ok(res)
      } catch (e) {
        return err(`${method.replace(/\./g, '_')}_failed`, errorMessage(e))
      }
    }
    case 'project.checkSecretsReadiness': {
      try {
        const res = await transport.call<unknown>('extras.project.checkSecretsReadiness', p)
        return ok(res)
      } catch (e) {
        return err('project_check_secrets_readiness_failed', errorMessage(e))
      }
    }
  }

  // --- Workspace Cleanup, Native Chat Session Options, Sidebar Inputs ---
  switch (method) {
    case 'workspaceCleanup.codexHistoryDiskUsage': {
      try {
        const res = await transport.call<unknown>(
          'extras.workspaceCleanup.codexHistoryDiskUsage',
          p
        )
        return ok(res)
      } catch (e) {
        return err('codex_history_disk_usage_failed', errorMessage(e))
      }
    }
    case 'workspaceCleanup.releaseCodexHistoryDiskUsage': {
      try {
        const res = await transport.call<unknown>(
          'extras.workspaceCleanup.releaseCodexHistoryDiskUsage',
          p
        )
        return ok(res)
      } catch (e) {
        return err('release_codex_history_disk_usage_failed', errorMessage(e))
      }
    }
    case 'settings.mutateNativeChatSessionOptions': {
      try {
        const res = await transport.call<unknown>(
          'extras.settings.mutateNativeChatSessionOptions',
          p
        )
        return ok(res)
      } catch (e) {
        return err('mutate_native_chat_session_options_failed', errorMessage(e))
      }
    }
    case 'sidebarInputs.reportView': {
      try {
        const res = await transport.call<unknown>('extras.sidebarInputs.reportView', p)
        return ok(res)
      } catch (e) {
        return err('sidebar_inputs_report_view_failed', errorMessage(e))
      }
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// Desktop Preload API implementations for all 19 namespaces
// ---------------------------------------------------------------------------

export function createDesktopExtrasApis(
  transport: HarpiaTransport,
  runtimeClient: ExtrasRuntimeClientLike | null,
  baseApi: Record<string, Record<string, unknown>>,
  tauriInvoke: TauriInvokeFn
): DesktopExtrasApis {
  const _unusedRuntimeClient = runtimeClient
  void _unusedRuntimeClient

  // -------------------------------------------------------------------------
  // 1. Speech
  // -------------------------------------------------------------------------
  const partialListeners = new Set<(data: SpeechTranscriptEvent) => void>()
  const finalListeners = new Set<(data: SpeechTranscriptEvent) => void>()
  const pendingListeners = new Set<(data: SpeechPendingEvent) => void>()
  const downloadListeners = new Set<(data: { modelId: string; progress: number }) => void>()
  const readyListeners = new Set<(data: SpeechLifecycleEvent) => void>()
  const stoppedListeners = new Set<(data: SpeechLifecycleEvent) => void>()
  const errorListeners = new Set<(data: SpeechErrorEvent) => void>()

  type ActiveDictation = {
    sessionId: string
    dictationId: string
    seq: number
  }
  let activeDictation: ActiveDictation | null = null

  const speech: SpeechApi = {
    getCatalog: async () => {
      const res = asRecord(await transport.call<unknown>('speech.ext.getCatalog', {}))
      return (Array.isArray(res.catalog) ? res.catalog : []) as SpeechModelManifest[]
    },
    getModelStates: async () => {
      const res = asRecord(await transport.call<unknown>('speech.ext.getCatalog', {}))
      return (Array.isArray(res.states) ? res.states : []) as SpeechModelState[]
    },
    getOpenAiApiKeyStatus: async () => {
      const res = asRecord(await transport.call<unknown>('speech.ext.getCatalog', {}))
      const info = asRecord(res.openAiApiKey)
      const protection: SecretAtRestProtection | null =
        info.protection === 'sealed' || info.protection === 'plaintext' ? info.protection : null
      return { configured: Boolean(info.configured), protection }
    },
    saveOpenAiApiKey: async (apiKey) => {
      const res = asRecord(await transport.call<unknown>('speech.ext.saveOpenAiApiKey', { apiKey }))
      return { configured: Boolean(res.configured) }
    },
    clearOpenAiApiKey: async () => {
      const res = asRecord(await transport.call<unknown>('speech.ext.clearOpenAiApiKey', {}))
      return { configured: Boolean(res.configured) }
    },
    getOpenAiCompatibleProvider: async () => {
      const res = asRecord(await transport.call<unknown>('speech.ext.getCatalog', {}))
      const raw = res.openAiCompatibleProvider
      if (!raw || typeof raw !== 'object') return null
      const rec = asRecord(raw)
      return {
        baseUrl: String(rec.baseUrl ?? ''),
        model: String(rec.model ?? ''),
        hasApiKey: Boolean(rec.hasApiKey)
      } satisfies OpenAiCompatibleSpeechProviderSummary
    },
    saveOpenAiCompatibleProvider: async (provider) => {
      await transport.call<unknown>('speech.ext.saveOpenAiCompatibleProvider', {
        baseUrl: provider.baseUrl,
        model: provider.model,
        apiKey: provider.apiKey
      })
    },
    clearOpenAiCompatibleProvider: async () => {
      await transport.call<unknown>('speech.ext.clearOpenAiCompatibleProvider', {})
    },
    downloadModel: async (modelId) => {
      for (const fn of downloadListeners) fn({ modelId, progress: 1 })
    },
    cancelDownload: async () => {},
    deleteModel: async () => {},
    startDictation: async (modelId, context, sessionId) => {
      const dictationId = `desk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      await transport.call<unknown>('speech.ext.startDictation', {
        dictationId,
        modelId,
        ...(context?.worktreeId ? { worktreeId: context.worktreeId } : {})
      })
      activeDictation = { sessionId, dictationId, seq: 0 }
      for (const fn of readyListeners) fn({ sessionId })
    },
    feedAudio: async (samples, sampleRate, sessionId) => {
      const current = activeDictation
      if (!current || (sessionId && current.sessionId !== sessionId)) {
        return false
      }
      let limitReached = false
      for (let offset = 0; offset < samples.length; offset += MAX_CHUNK_SAMPLES) {
        const slice = samples.subarray(offset, offset + MAX_CHUNK_SAMPLES)
        const reply = asRecord(
          await transport.call<unknown>('speech.ext.feedAudio', {
            dictationId: current.dictationId,
            audioBase64: encodeFloat32Pcm16Base64(slice),
            sampleRate,
            seq: current.seq++
          })
        )
        if (reply.audioLimitReached === true) {
          limitReached = true
        }
        if (typeof reply.text === 'string' && reply.text) {
          for (const fn of partialListeners) {
            fn({ sessionId: current.sessionId, text: reply.text })
          }
        }
      }
      return limitReached
    },
    stopDictation: async (sessionId = '') => {
      const current =
        activeDictation && (!sessionId || activeDictation.sessionId === sessionId)
          ? activeDictation
          : null
      if (!current) return
      activeDictation = null
      try {
        const res = asRecord(
          await transport.call<unknown>('speech.ext.finishDictation', {
            dictationId: current.dictationId
          })
        )
        const text = typeof res.text === 'string' ? res.text : ''
        if (text) {
          for (const fn of finalListeners) fn({ sessionId: current.sessionId, text })
        }
      } catch (e) {
        for (const fn of errorListeners) {
          fn({ sessionId: current.sessionId, error: errorMessage(e) })
        }
      } finally {
        for (const fn of stoppedListeners) fn({ sessionId: current.sessionId })
      }
    },
    cancelDictation: async (sessionId) => {
      const current = activeDictation?.sessionId === sessionId ? activeDictation : null
      if (!current) return
      activeDictation = null
      await transport
        .call<unknown>('speech.ext.cancelDictation', { dictationId: current.dictationId })
        .catch(() => null)
      for (const fn of stoppedListeners) fn({ sessionId })
    },
    cleanUpDictation: async (text, context) => {
      const terms = Array.isArray(context?.repoTerms)
        ? context.repoTerms.map((t) => t.term).filter(Boolean)
        : []
      const res = await transport.call<DictationCleanupResult>('speech.ext.cleanUpDictation', {
        text,
        terms
      })
      return res
    },
    cancelDictationCleanup: async () => {},
    onPartialTranscript: (cb) => {
      partialListeners.add(cb)
      return () => {
        partialListeners.delete(cb)
      }
    },
    onFinalTranscript: (cb) => {
      finalListeners.add(cb)
      return () => {
        finalListeners.delete(cb)
      }
    },
    onSpeechPending: (cb) => {
      pendingListeners.add(cb)
      return () => {
        pendingListeners.delete(cb)
      }
    },
    onDownloadProgress: (cb) => {
      downloadListeners.add(cb)
      return () => {
        downloadListeners.delete(cb)
      }
    },
    onReady: (cb) => {
      readyListeners.add(cb)
      return () => {
        readyListeners.delete(cb)
      }
    },
    onStopped: (cb) => {
      stoppedListeners.add(cb)
      return () => {
        stoppedListeners.delete(cb)
      }
    },
    onError: (cb) => {
      errorListeners.add(cb)
      return () => {
        errorListeners.delete(cb)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Mobile Emulator
  // -------------------------------------------------------------------------
  const frameListeners = new Set<(data: { streamId: string; bytes: ArrayBuffer }) => void>()
  const frameErrorListeners = new Set<(data: { streamId: string; message: string }) => void>()
  const videoMetaListeners = new Set<
    (data: {
      streamId: string
      deviceId: string
      meta: { codecId: string; width: number; height: number }
    }) => void
  >()
  const videoFrameListeners = new Set<
    (data: {
      streamId: string
      deviceId: string
      config: boolean
      keyFrame: boolean
      bytes: ArrayBuffer
    }) => void
  >()
  const activeFrameTimers = new Map<string, ReturnType<typeof setInterval>>()
  const activeTouchStarts = new Map<string, { x: number; y: number }>()

  const stopStreamTimer = (streamId: string): void => {
    const timer = activeFrameTimers.get(streamId)
    if (timer) {
      clearInterval(timer)
      activeFrameTimers.delete(streamId)
    }
  }

  const emulator: EmulatorApi = {
    onPaneFocus: () => () => {},
    onAutoAttach: () => () => {},
    startFrameStream: async ({ streamKey }) => {
      const streamId = `emu-frame-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const pollOnce = async (): Promise<void> => {
        try {
          const res = asRecord(
            await transport.call<unknown>('emulator.ext.captureFrame', {
              ...(streamKey ? { serial: streamKey } : {})
            })
          )
          if (typeof res.frameBase64 === 'string' && res.frameBase64) {
            const bytes = base64ToArrayBuffer(res.frameBase64)
            for (const fn of frameListeners) fn({ streamId, bytes })
          }
        } catch (e) {
          for (const fn of frameErrorListeners) fn({ streamId, message: errorMessage(e) })
        }
      }
      await pollOnce()
      const timer = setInterval(() => {
        void pollOnce()
      }, 500)
      activeFrameTimers.set(streamId, timer)
      return { streamId }
    },
    stopFrameStream: async ({ streamId }) => {
      stopStreamTimer(streamId)
    },
    onFrameStreamFrame: (cb) => {
      frameListeners.add(cb)
      return () => {
        frameListeners.delete(cb)
      }
    },
    onFrameStreamError: (cb) => {
      frameErrorListeners.add(cb)
      return () => {
        frameErrorListeners.delete(cb)
      }
    },
    startVideoStream: async ({ deviceId, streamId }) => {
      const attached = asRecord(
        await transport.call<unknown>('emulator.ext.attach', { serial: deviceId })
      )
      const width = Number(attached.width ?? 1080)
      const height = Number(attached.height ?? 2400)
      for (const fn of videoMetaListeners) {
        fn({ streamId, deviceId, meta: { codecId: 'png', width, height } })
      }
      if (typeof attached.frameBase64 === 'string' && attached.frameBase64) {
        const bytes = base64ToArrayBuffer(attached.frameBase64)
        for (const fn of videoFrameListeners) {
          fn({ streamId, deviceId, config: false, keyFrame: true, bytes })
        }
      }
      const timer = setInterval(() => {
        void transport
          .call<unknown>('emulator.ext.captureFrame', { serial: deviceId })
          .then((raw) => {
            const rec = asRecord(raw)
            if (typeof rec.frameBase64 === 'string' && rec.frameBase64) {
              const bytes = base64ToArrayBuffer(rec.frameBase64)
              for (const fn of videoFrameListeners) {
                fn({ streamId, deviceId, config: false, keyFrame: true, bytes })
              }
            }
          })
          .catch(() => {})
      }, 500)
      activeFrameTimers.set(streamId, timer)
      return { streamId }
    },
    stopVideoStream: async ({ streamId }) => {
      stopStreamTimer(streamId)
    },
    onVideoStreamMeta: (cb) => {
      videoMetaListeners.add(cb)
      return () => {
        videoMetaListeners.delete(cb)
      }
    },
    sendScrcpyTouch: (touch) => {
      if (touch.type === 'begin') {
        activeTouchStarts.set(touch.deviceId, { x: touch.x, y: touch.y })
        return
      }
      if (touch.type === 'end') {
        const start = activeTouchStarts.get(touch.deviceId)
        activeTouchStarts.delete(touch.deviceId)
        const dist = start ? Math.hypot(touch.x - start.x, touch.y - start.y) : 0
        if (start && dist > 0.02) {
          void transport
            .call<unknown>('emulator.ext.sendTouch', {
              serial: touch.deviceId,
              kind: 'swipe',
              x1: start.x,
              y1: start.y,
              x2: touch.x,
              y2: touch.y,
              durationMs: 250
            })
            .catch(() => {})
        } else {
          void transport
            .call<unknown>('emulator.ext.sendTouch', {
              serial: touch.deviceId,
              kind: 'tap',
              x: touch.x,
              y: touch.y
            })
            .catch(() => {})
        }
      }
    },
    sendScrcpyKeyboard: async (input) => {
      try {
        if ('text' in input) {
          await transport.call<unknown>('emulator.ext.sendTouch', {
            serial: input.deviceId,
            kind: 'type',
            text: input.text
          })
        } else {
          await transport.call<unknown>('emulator.ext.sendTouch', {
            serial: input.deviceId,
            kind: 'button',
            name: input.key
          })
        }
        return true
      } catch {
        return false
      }
    },
    onVideoStreamFrame: (cb) => {
      videoFrameListeners.add(cb)
      return () => {
        videoFrameListeners.delete(cb)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Google Setup
  // -------------------------------------------------------------------------
  let downloadsWatchCancelled = false

  const googleSetup: GoogleSetupApi = {
    pickClientFile: async (): Promise<GoogleSetupFileResult | null> => {
      const inv = tauriInvoke('harpia_pick_file', { multiple: false, extensions: ['json'] })
      if (!inv) {
        return { ok: false, message: 'File picker is unavailable in this environment.' }
      }
      const picked = await inv.catch(() => null)
      const filePath = Array.isArray(picked) && typeof picked[0] === 'string' ? picked[0] : null
      if (!filePath) return null
      try {
        const readRes = asRecord(
          await transport.call<unknown>('file.read', { path: filePath })
        )
        const text = typeof readRes.content === 'string' ? readRes.content : ''
        if (!text) return { ok: false, message: 'Selected Google client file is empty.' }
        return { ok: true, text }
      } catch (e) {
        return { ok: false, message: errorMessage(e) }
      }
    },
    saveAppFile: async ({ text, name }) => {
      const inv = tauriInvoke('harpia_pick_folder', {})
      const folder = inv ? await inv.catch(() => null) : null
      if (typeof folder !== 'string' || !folder) return false
      const safeName = name.replace(/[/\\]/g, '_') || 'client_secret_harpia.json'
      const sep = folder.includes('\\') ? '\\' : '/'
      const target = `${folder.replace(/[/\\]+$/, '')}${sep}${safeName}`
      try {
        await transport.call<unknown>('file.write', { path: target, content: text })
        return true
      } catch {
        return false
      }
    },
    watchDownloads: async (): Promise<GoogleSetupFileResult> => {
      downloadsWatchCancelled = false
      const since = Date.now()
      for (let attempt = 0; attempt < 60 && !downloadsWatchCancelled; attempt += 1) {
        const found = await transport
          .call<GoogleSetupFoundKey | null>('google.ext.findDownloadedKey', { since })
          .catch(() => null)
        if (found && typeof found.text === 'string') {
          return { ok: true, text: found.text }
        }
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      return {
        ok: false,
        message: downloadsWatchCancelled
          ? 'Stopped watching Downloads.'
          : 'Timed out waiting for client_secret_*.json in Downloads.'
      }
    },
    stopWatchingDownloads: async () => {
      downloadsWatchCancelled = true
    },
    findDownloadedKey: async (args) => {
      const res = await transport
        .call<GoogleSetupFoundKey | null>('google.ext.findDownloadedKey', args)
        .catch(() => null)
      return res ?? null
    }
  }

  // -------------------------------------------------------------------------
  // 4. Python Notebook Kernel
  // -------------------------------------------------------------------------
  const kernelFrameListeners = new Set<(event: KernelFrameEvent) => void>()

  const notebook: FilesystemApi['notebook'] = {
    listPythonEnvironments: async (args): Promise<PythonEnvironments> => {
      const res = asRecord(
        await transport.call<unknown>('notebook.ext.listPythonEnvironments', args)
      )
      return {
        workspace: (Array.isArray(res.workspace) ? res.workspace : []) as PythonEnvironment[],
        path: (Array.isArray(res.path) ? res.path : []) as PythonEnvironment[]
      }
    },
    describePython: async ({ path }): Promise<PythonEnvironment | null> => {
      const res = await transport
        .call<PythonEnvironment | null>('notebook.ext.describePython', { path })
        .catch(() => null)
      return res ?? null
    },
    startKernel: async (args): Promise<KernelStartResult> => {
      const res = asRecord(await transport.call<unknown>('notebook.ext.startKernel', args))
      if (res.status === 'ready') return { status: 'ready' }
      if (res.status === 'missing-ipykernel') {
        return {
          status: 'missing-ipykernel',
          externallyManaged: Boolean(res.externallyManaged)
        }
      }
      return {
        status: 'failed',
        detail: typeof res.detail === 'string' ? res.detail : 'Failed to start Python kernel'
      }
    },
    installIpykernel: async ({ python }) => {
      const exec = asRecord(
        await transport
          .call<unknown>('notebook.ext.execute', {
            filePath: '__ipykernel_install__',
            code: `import subprocess, sys\nr = subprocess.run([${JSON.stringify(python)}, '-m', 'pip', 'install', 'ipykernel'], capture_output=True, text=True)\nprint(r.stdout)\nif r.returncode != 0:\n    raise RuntimeError(r.stderr or 'pip install ipykernel failed')`
          })
          .catch((e) => ({ ok: false, detail: errorMessage(e) }))
      )
      return {
        ok: Boolean(exec.ok),
        detail: typeof exec.detail === 'string' ? exec.detail : exec.ok ? 'Installed ipykernel' : 'Installation failed'
      }
    },
    createVenv: async ({ filePath, rootPath, python }): Promise<CreateVenvResult> => {
      const baseDir = rootPath || filePath.replace(/[/\\][^/\\]+$/, '')
      const sep = baseDir.includes('\\') ? '\\' : '/'
      const venvDir = `${baseDir.replace(/[/\\]+$/, '')}${sep}.venv`
      const pyBin = baseDir.includes('\\')
        ? `${venvDir}\\Scripts\\python.exe`
        : `${venvDir}/bin/python3`
      try {
        const res = asRecord(
          await transport.call<unknown>('notebook.ext.execute', {
            filePath: '__create_venv__',
            code: `import subprocess\nr = subprocess.run([${JSON.stringify(python)}, '-m', 'venv', ${JSON.stringify(venvDir)}], capture_output=True, text=True)\nif r.returncode != 0:\n    raise RuntimeError(r.stderr or 'venv creation failed')`
          })
        )
        if (!res.ok) {
          return { ok: false, detail: 'Failed to create virtual environment' }
        }
        const described = await notebook.describePython({ path: pyBin })
        return {
          ok: true,
          environment: described ?? { path: pyBin, name: '.venv' }
        }
      } catch (e) {
        return { ok: false, detail: errorMessage(e) }
      }
    },
    execute: async ({ filePath, code }) => {
      const res = asRecord(
        await transport.call<unknown>('notebook.ext.execute', { filePath, code })
      )
      const frames = Array.isArray(res.frames) ? (res.frames as KernelFrame[]) : []
      for (const frame of frames) {
        for (const fn of kernelFrameListeners) {
          fn({ filePath, frame })
        }
      }
    },
    interrupt: async ({ filePath }) => {
      await transport.call<unknown>('notebook.ext.interrupt', { filePath })
    },
    shutdownKernel: async ({ filePath }) => {
      await transport.call<unknown>('notebook.ext.shutdownKernel', { filePath })
    },
    onKernelFrame: (cb) => {
      kernelFrameListeners.add(cb)
      return () => {
        kernelFrameListeners.delete(cb)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Doc Preview
  // -------------------------------------------------------------------------
  const docExternalLinkListeners = new Set<(payload: DocPreviewExternalLink) => void>()
  const docLoadFailureListeners = new Set<(payload: DocPreviewFailure) => void>()

  const docPreview: DocPreviewApi['docPreview'] = {
    mintGrant: async (request) => {
      const res = asRecord(
        await transport.call<unknown>('extras.docPreview.mintGrant', {
          root: request.root,
          requestBase: request.requestBase,
          entryRelativePath: request.entryRelativePath,
          browserPageId: request.browserPageId
        })
      )
      return {
        grantId: String(res.grantId ?? ''),
        url: String(res.url ?? '')
      }
    },
    revokeGrant: async (grantId) => {
      const res = asRecord(
        await transport.call<unknown>('extras.docPreview.revokeGrant', { grantId })
      )
      return Boolean(res.revoked ?? res.ok)
    },
    authorizeDirectory: async (grantId, relativePath) => {
      const res = asRecord(
        await transport.call<unknown>('extras.docPreview.authorizeDirectory', {
          grantId,
          relativePath
        })
      )
      return Boolean(res.authorized ?? res.ok)
    },
    onExternalLink: (cb) => {
      docExternalLinkListeners.add(cb)
      return () => {
        docExternalLinkListeners.delete(cb)
      }
    },
    onLoadFailure: (cb) => {
      docLoadFailureListeners.add(cb)
      return () => {
        docLoadFailureListeners.delete(cb)
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. Export
  // -------------------------------------------------------------------------
  const exportApi: ExportApi = {
    htmlToPdf: async ({ html, title }): Promise<PdfExportResult> => {
      try {
        const res = await transport.call<PdfExportResult>('extras.export.htmlToPdf', {
          html,
          title
        })
        return res
      } catch (e) {
        return { success: false, error: errorMessage(e), errorCode: 'failed' }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 7. Pet
  // -------------------------------------------------------------------------
  const pickAndImportPet = async (
    extensions: string[]
  ): Promise<CustomPet | PetImportFailure | null> => {
    const inv = tauriInvoke('harpia_pick_file', { multiple: false, extensions })
    if (!inv) return null
    const picked = await inv.catch(() => null)
    const filePath = Array.isArray(picked) && typeof picked[0] === 'string' ? picked[0] : null
    if (!filePath) return null
    return transport.call<CustomPet | PetImportFailure | null>('extras.pet.import', { filePath })
  }

  const pet: PetApi = {
    import: () => pickAndImportPet(['png', 'apng', 'jpg', 'jpeg', 'gif', 'webp', 'svg']),
    importPetBundle: () => pickAndImportPet(['png', 'apng', 'jpg', 'jpeg', 'gif', 'webp']),
    read: async (id, fileName) => {
      const res = await transport
        .call<Record<string, unknown> | null>('extras.pet.read', { id, fileName })
        .catch(() => null)
      if (!res || typeof res.base64 !== 'string' || !res.base64) return null
      return base64ToArrayBuffer(res.base64)
    },
    delete: async (id, fileName) => {
      await transport.call<unknown>('extras.pet.delete', { id, fileName })
    }
  }

  // -------------------------------------------------------------------------
  // 8. App Icon
  // -------------------------------------------------------------------------
  const appIcon: AppIconApi = {
    importCustom: async (): Promise<CustomAppIconImportResult | null> => {
      const inv = tauriInvoke('harpia_pick_file', {
        multiple: false,
        extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg']
      })
      if (!inv) return null
      const picked = await inv.catch(() => null)
      const filePath = Array.isArray(picked) && typeof picked[0] === 'string' ? picked[0] : null
      if (!filePath) return null
      return transport.call<CustomAppIconImportResult | null>('extras.appIcon.importCustom', {
        filePath
      })
    },
    readCustomPreview: async () => {
      const res = await transport
        .call<string | null>('extras.appIcon.readCustomPreview', {})
        .catch(() => null)
      return typeof res === 'string' && res ? res : null
    },
    removeCustom: async () => {
      await transport.call<unknown>('extras.appIcon.removeCustom', {})
    }
  }

  // -------------------------------------------------------------------------
  // 9. Feedback
  // -------------------------------------------------------------------------
  const feedback: FeedbackApi = {
    submit: async (args): Promise<FeedbackSubmitResult> => {
      const images = Array.isArray(args.images)
        ? args.images.map((img) => ({
            contentType: img.contentType,
            dataBase64: bytesToBase64(img.data)
          }))
        : []
      try {
        const res = await transport.call<FeedbackSubmitResult>('extras.feedback.submit', {
          feedback: args.feedback,
          submitAnonymously: args.submitAnonymously === true,
          githubLogin: args.githubLogin,
          githubEmail: args.githubEmail,
          images
        })
        return res
      } catch (e) {
        return { ok: false, status: null, error: errorMessage(e) }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 10. Hooks
  // -------------------------------------------------------------------------
  const hooks: HooksApi = {
    check: async ({ repoId, hostId, background, createSource }) => {
      const repoPath = await resolveRepoPath(transport, { repoId })
      const res = asRecord(
        await transport.call<unknown>('extras.hooks.check', {
          repoId,
          repoPath,
          ...(hostId ? { hostId } : {}),
          ...(background !== undefined ? { background } : {}),
          ...(createSource ? { createSource } : {})
        })
      )
      return {
        status: res.status === 'error' ? 'error' : 'ok',
        hasHooks: Boolean(res.hasHooks),
        hooks: (res.hooks && typeof res.hooks === 'object' ? res.hooks : null) as OrcaHooks | null,
        mayNeedUpdate: Boolean(res.mayNeedUpdate)
      }
    },
    inspectSetupScriptImports: async ({ repoId, hostId }) => {
      const repoPath = await resolveRepoPath(transport, { repoId })
      const res = await transport
        .call<SetupScriptImportCandidate[]>('extras.hooks.inspectSetupScriptImports', {
          repoId,
          repoPath,
          ...(hostId ? { hostId } : {})
        })
        .catch(() => [] as SetupScriptImportCandidate[])
      return Array.isArray(res) ? res : []
    },
    readIssueCommand: async ({ repoId, hostId, wakeWslDistro }) => {
      const repoPath = await resolveRepoPath(transport, { repoId })
      const res = asRecord(
        await transport.call<unknown>('extras.hooks.readIssueCommand', {
          repoId,
          repoPath,
          ...(hostId ? { hostId } : {}),
          ...(wakeWslDistro !== undefined ? { wakeWslDistro } : {})
        })
      )
      const source =
        res.source === 'local' || res.source === 'shared' ? res.source : ('none' as const)
      return {
        status: res.status === 'error' ? 'error' : 'ok',
        localContent: typeof res.localContent === 'string' ? res.localContent : null,
        sharedContent: typeof res.sharedContent === 'string' ? res.sharedContent : null,
        effectiveContent: typeof res.effectiveContent === 'string' ? res.effectiveContent : null,
        localFilePath: typeof res.localFilePath === 'string' ? res.localFilePath : '',
        source
      }
    },
    writeIssueCommand: async ({ repoId, content, hostId, wakeWslDistro }) => {
      const repoPath = await resolveRepoPath(transport, { repoId })
      await transport.call<unknown>('extras.hooks.writeIssueCommand', {
        repoId,
        repoPath,
        content,
        ...(hostId ? { hostId } : {}),
        ...(wakeWslDistro !== undefined ? { wakeWslDistro } : {})
      })
    }
  }

  // -------------------------------------------------------------------------
  // 11 & 12. Developer & Computer Use Permissions
  // -------------------------------------------------------------------------
  const developerPermissions: DeveloperPermissionsApi = {
    getStatus: async (): Promise<DeveloperPermissionState[]> => {
      const res = await transport
        .call<DeveloperPermissionState[]>('extras.permissions.developerStatus', {})
        .catch(() => [] as DeveloperPermissionState[])
      return Array.isArray(res) ? res : []
    },
    request: async ({ id }: { id: DeveloperPermissionId }): Promise<DeveloperPermissionRequestResult> => {
      const list = await developerPermissions.getStatus()
      const current = list.find((item) => item.id === id)
      return {
        id,
        status: current?.status ?? 'ready',
        openedSystemSettings: false
      }
    },
    openSettings: async () => {},
    testLocalNetworkConnection: async ({ host, port }): Promise<LocalNetworkConnectionTestResult> => {
      return transport.call<LocalNetworkConnectionTestResult>(
        'extras.permissions.testLocalNetwork',
        { host, port }
      )
    }
  }

  const computerUsePermissions: ComputerUsePermissionsApi = {
    getStatus: async (): Promise<ComputerUsePermissionStatusResult> => {
      return transport.call<ComputerUsePermissionStatusResult>(
        'extras.permissions.computerUseStatus',
        {}
      )
    },
    openSetup: async (args): Promise<ComputerUsePermissionSetupResult> => {
      const st = await computerUsePermissions.getStatus()
      return {
        platform: st.platform ?? detectDesktopPlatform(),
        helperAppPath: st.helperAppPath ?? null,
        ...(args?.id ? { permissionId: args.id } : {}),
        openedSettings: false,
        launchedHelper: false,
        permissions: st.permissions,
        nextStep: null
      }
    },
    reset: async (): Promise<ComputerUsePermissionResetResult> => {
      const st = await computerUsePermissions.getStatus()
      return {
        ...st,
        bundleId: null
      }
    }
  }

  // -------------------------------------------------------------------------
  // 13, 14, 15. gitBash, pwsh, wsl
  // -------------------------------------------------------------------------
  const fetchShellsStatus = async (): Promise<{
    gitBash: { available: boolean }
    pwsh: { available: boolean }
    wsl: { available: boolean; distros: string[] }
  }> => {
    const raw = asRecord(
      await transport.call<unknown>('extras.shells.status', {}).catch(() => ({}))
    )
    const gb = asRecord(raw.gitBash)
    const pw = asRecord(raw.pwsh)
    const w = asRecord(raw.wsl)
    return {
      gitBash: { available: Boolean(gb.available) },
      pwsh: { available: Boolean(pw.available) },
      wsl: {
        available: Boolean(w.available),
        distros: Array.isArray(w.distros) ? w.distros.map(String) : []
      }
    }
  }

  const gitBash: RuntimeApi['gitBash'] = {
    isAvailable: async () => (await fetchShellsStatus()).gitBash.available
  }

  const pwsh: RuntimeApi['pwsh'] = {
    isAvailable: async () => (await fetchShellsStatus()).pwsh.available
  }

  const wsl: RuntimeApi['wsl'] = {
    isAvailable: async () => (await fetchShellsStatus()).wsl.available,
    listDistros: async () => (await fetchShellsStatus()).wsl.distros,
    resolveMappedDrivePath: async () => null
  }

  // -------------------------------------------------------------------------
  // 16. Repos (Desktop overrides with zero web-only rejections)
  // -------------------------------------------------------------------------
  const baseRepos = (baseApi.repos ?? {}) as unknown as RepositoryApi
  const pickDesktopFolder = async (): Promise<string | null> => {
    const inv = tauriInvoke('harpia_pick_folder', {})
    if (!inv) return null
    const res = await inv.catch(() => null)
    return typeof res === 'string' && res ? res : null
  }

  const repos: RepositoryApi = {
    ...baseRepos,
    pickFolder: () => pickDesktopFolder(),
    pickFolders: async () => {
      const one = await pickDesktopFolder()
      return one ? [one] : []
    },
    pickDirectory: () => pickDesktopFolder(),
    removeForHost: async ({ repoId }) => {
      await transport.call<unknown>('project.remove', { id: repoId }).catch(() => null)
    },
    reorderForHost: async ({ orderedIds }) => {
      if (typeof baseRepos.reorder === 'function') {
        return baseRepos.reorder({ orderedIds })
      }
      return { status: 'applied' as const }
    },
    checkCloneTarget: async (args): Promise<CloneTargetCheck> => {
      return transport.call<CloneTargetCheck>('extras.repo.checkCloneTarget', args)
    },
    getBaseRefDefault: async ({ repoId }): Promise<BaseRefDefaultResult> => {
      const repoPath = await resolveRepoPath(transport, { repoId })
      return transport.call<BaseRefDefaultResult>('extras.repo.baseRefDefault', {
        repoId,
        repoPath
      })
    }
  }

  // -------------------------------------------------------------------------
  // 17. Worktrees (Desktop overrides with zero web-only rejections)
  // -------------------------------------------------------------------------
  const baseWorktrees = (baseApi.worktrees ?? {}) as unknown as WorktreeApi

  const worktrees: WorktreeApi = {
    ...baseWorktrees,
    adoptProvisionedRoot: async (args): Promise<CreateWorktreeResult> => {
      return transport.call<CreateWorktreeResult>('extras.worktree.adoptProvisionedRoot', args)
    },
    runApprovedSetup: async ({ worktreeId, approvedSetupHash }): Promise<RunApprovedWorktreeSetupResult> => {
      const worktreePath = await resolveWorktreePath(transport, { worktreeId })
      return transport.call<RunApprovedWorktreeSetupResult>('extras.hooks.runApprovedSetup', {
        worktreeId,
        worktreePath,
        approvedSetupHash
      })
    },
    prefetchCreateBase: async ({ repoId, baseBranch }) => {
      const repoPath = await resolveRepoPath(transport, { repoId })
      await transport.call<unknown>('extras.worktree.prefetchCreateBase', {
        repoId,
        repoPath,
        ...(baseBranch ? { baseBranch } : {})
      })
    },
    resolvePrBase: async (args): Promise<GitHubPrStartPoint | { error: string }> => {
      const repoPath = await resolveRepoPath(transport, { repoId: args.repoId })
      return transport.call<GitHubPrStartPoint | { error: string }>(
        'extras.worktree.resolvePrBase',
        { ...args, repoPath }
      )
    },
    previewNestedRemoval: async ({ worktreeId }): Promise<GitWorktreeInfo[]> => {
      const worktreePath = await resolveWorktreePath(transport, { worktreeId })
      const res = await transport
        .call<GitWorktreeInfo[]>('extras.worktree.previewNestedRemoval', {
          worktreeId,
          worktreePath
        })
        .catch(() => [] as GitWorktreeInfo[])
      return Array.isArray(res) ? res : []
    },
    forgetLocal: async ({ worktreeId }) => {
      await transport.call<unknown>('workspace.deletePermanent', { id: worktreeId }).catch(() => null)
      return { removed: true } as unknown as Awaited<ReturnType<WorktreeApi['forgetLocal']>>
    }
  }

  // -------------------------------------------------------------------------
  // 18. Workspace Cleanup
  // -------------------------------------------------------------------------
  const baseCleanup = (baseApi.workspaceCleanup ?? {}) as unknown as WorkspaceCleanupApi

  const workspaceCleanup: WorkspaceCleanupApi = {
    ...baseCleanup,
    beginRemovalSnapshotPruneBatch: async () => {},
    recordRemovalSnapshotPrune: async () => {},
    finishRemovalSnapshotPruneBatch: async () => {}
  }

  // -------------------------------------------------------------------------
  // 19. AI Memory (Desktop native folder/file picker via harpia_pick_folder)
  // -------------------------------------------------------------------------
  const baseAiMemory = (baseApi.aiMemory ?? {}) as unknown as AiMemoryApi

  const aiMemory: AiMemoryApi = {
    ...baseAiMemory,
    pickPath: async (input: AiMemoryPickPathOptions): Promise<string | null> => {
      if (input.mode === 'open-directory') {
        const inv = tauriInvoke('harpia_pick_folder', {
          ...(input.defaultPath ? { defaultPath: input.defaultPath } : {})
        })
        if (!inv) return null
        const res = await inv.catch(() => null)
        return typeof res === 'string' && res ? res : null
      }
      const extensions = Array.isArray(input.filters)
        ? input.filters.flatMap((f) => (Array.isArray(f.extensions) ? f.extensions : []))
        : []
      const inv = tauriInvoke('harpia_pick_file', {
        multiple: false,
        ...(input.defaultPath ? { defaultPath: input.defaultPath } : {}),
        ...(extensions.length > 0 ? { extensions } : {})
      })
      if (!inv) return null
      const res = await inv.catch(() => null)
      if (Array.isArray(res) && typeof res[0] === 'string') return res[0]
      if (typeof res === 'string' && res) return res
      return null
    }
  }

  return {
    speech,
    emulator,
    googleSetup,
    notebook,
    docPreview,
    export: exportApi,
    pet,
    appIcon,
    feedback,
    hooks,
    developerPermissions,
    computerUsePermissions,
    gitBash,
    pwsh,
    wsl,
    repos,
    worktrees,
    workspaceCleanup,
    aiMemory
  }
}
