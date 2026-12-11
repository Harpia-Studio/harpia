import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type {
  AgentStatusCacheIdentity,
  AgentStatusClearIpcPayload,
  AgentStatusIpcPayload,
  MigrationUnsupportedPtyEntry
} from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { ComputerAwakeStatus } from '../../shared/app-lifecycle/computer-awake-mode'
import { normalizeComputerAwakeMode } from '../../shared/app-lifecycle/computer-awake-mode'
import { uiHostZoomFactorFromLevel } from '../../shared/app-lifecycle/windows/ui-zoom-level'
import type { LinkPreviewRequest, LinkPreviewResult } from '../../shared/browser/link-preview'
import type { PerfNoticeSignals } from '../../shared/diagnostics/perf-notice-signals'
import type { MemorySnapshot } from '../../shared/diagnostics/process-stats-types'
import type { LocalLogTailChangedPayload, LocalLogTailReadResult } from '../../shared/file-content/local-log-tail-types'
import type { NativeFileDropRejectionReason } from '../../shared/file-import/native-file-drop'
import type { PreparedDroppedPaths } from '../../shared/file-import/native-file-drop-preparation'
import type { KeybindingActionId, KeybindingFileSnapshot } from '../../shared/keybindings/types'
import { EMPTY_PTY_MAIN_DELIVERY_DIAGNOSTICS } from '../../shared/terminal/pty/diagnostics/pty-delivery-diagnostics'
import type { PtyFencedTerminationOutcome } from '../../shared/terminal/pty/lifecycle/pty-fenced-termination'
import type { PtyListedSession, PtySessionLifecycle } from '../../shared/terminal/pty/lifecycle/pty-listed-session'
import type {
  HostProcessInspection,
  TerminalProcessInspection
} from '../../shared/terminal/pty/lifecycle/terminal-process-inspection'
import {
  getLocalhostWorktreeHostLabel,
  parseLoopbackUrlWithPort,
  type LocalhostWorktreeLabelResult,
  type LocalhostWorktreeLabelRoute
} from '../../shared/workspace/ports/localhost-worktree-labels'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = [
  'pty',
  'fs',
  'clipboard',
  'ui',
  'agentStatus',
  'agentAwake',
  'localhostWorktreeLabels',
  'memory',
  'keybindings',
  'linkPreview'
] as const

const RUNTIME_ID = 'harpia-local-runtime'
const KEYBINDINGS_SETTINGS_KEY = 'keybindings.overrides.v1'
const UI_STATE_STORAGE_KEY = 'harpia.ui.state'

export type TauriInvokeFn = (
  cmd: string,
  args?: Record<string, unknown>
) => Promise<unknown> | null

export type TerminalFilesRuntimeClientLike = {
  call: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; force?: boolean; expectedConnectionEpoch?: number }
  ) => Promise<RuntimeRpcResponse<T>>
  onUiStateChanged?: (cb: (payload: Record<string, unknown>) => void) => () => void
  onFsChanged?: (cb: (payload: Record<string, unknown>) => void) => () => void
  mapFsChangedPayload?: (raw: Record<string, unknown>) => {
    worktreePath: string
    events: Array<{
      kind: 'create' | 'update' | 'delete' | 'rename' | 'overflow'
      absolutePath: string
    }>
  } | null
}

export type DesktopClipboardApi = {
  readImage: () => Promise<{ base64: string; mimeType: string } | null>
  readText: () => Promise<string>
  writeText: (text: string) => Promise<void>
  saveImageAsTempFile: (args: {
    contentBase64: string
    mimeType?: string
  }) => Promise<{ ok: true; filePath: string; path: string; mimeType: string; sizeBytes: number }>
  commitImageUpload: (args: {
    uploadId?: string
    tempPath?: string
  }) => Promise<{ ok: true; filePath: string; path: string; mimeType: string; sizeBytes: number }>
}

export type DesktopTerminalAndFsApis = {
  pty: PreloadApi['pty']
  fs: PreloadApi['fs']
  clipboard: DesktopClipboardApi
  ui: PreloadApi['ui']
  agentStatus: PreloadApi['agentStatus']
  agentAwake: PreloadApi['agentAwake']
  localhostWorktreeLabels: PreloadApi['localhostWorktreeLabels']
  memory: PreloadApi['memory']
  keybindings: PreloadApi['keybindings']
  linkPreview: PreloadApi['linkPreview']
}

type RustTerminalSummary = {
  id: string
  workspaceId?: string | null
  cwd?: string
  shell?: string
  pid?: number | null
  cols?: number
  rows?: number
  alive?: boolean
  createdAtMs?: number
  title?: string
}

type PaneRegistryEntry = {
  ptyId: string
  tabId?: string
  leafId?: string
  paneKey?: string
  worktreeId?: string
  title?: string
  cwd: string
  cols: number
  rows: number
  incarnationId: string
  pid?: number
  focused: boolean
  visible: boolean
}

const paneRegistry = new Map<string, PaneRegistryEntry>()
const paneTitles = new Map<string, string>()
let activeFocusedPtyId: string | null = null
let rpcCounter = 0

function nextRpcId(): string {
  rpcCounter += 1
  return `term-fs-rpc-${rpcCounter}`
}

function ok<TResult>(result: TResult): RuntimeRpcResponse<TResult> {
  return {
    id: nextRpcId(),
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: nextRpcId(),
    ok: false,
    error: { code, message },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function extractString(rec: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return ''
}

function extractOptionalNumber(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val
    }
  }
  return undefined
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j])
    }
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, '')
  if (!cleaned) return new Uint8Array(0)
  const binary = atob(cleaned)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function patchNamespace<T extends Record<string, unknown>>(
  base: Record<string, unknown> | undefined,
  overrides: Record<string, unknown>
): T {
  const orig = base && typeof base === 'object' ? base : {}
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
      const desc = Reflect.getOwnPropertyDescriptor(orig, prop)
      return desc ? { ...desc, configurable: true } : undefined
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
  }) as unknown as T
}

async function listRustTerminals(transport: HarpiaTransport): Promise<RustTerminalSummary[]> {
  const raw = await transport
    .call<RustTerminalSummary[] | { terminals?: RustTerminalSummary[]; sessions?: RustTerminalSummary[] }>(
      'terminal.list',
      {}
    )
    .catch(() => [])
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.terminals)) return raw.terminals
    if (Array.isArray(raw.sessions)) return raw.sessions
  }
  return []
}

async function resolvePtyPid(
  transport: HarpiaTransport,
  ptyId: string,
  explicitPid?: number
): Promise<number | undefined> {
  if (typeof explicitPid === 'number' && Number.isFinite(explicitPid) && explicitPid > 0) {
    return explicitPid
  }
  const cached = paneRegistry.get(ptyId)
  if (cached?.pid && cached.pid > 0) {
    return cached.pid
  }
  const terminals = await listRustTerminals(transport)
  const found = terminals.find((t) => t.id === ptyId)
  if (found && typeof found.pid === 'number' && found.pid > 0) {
    if (cached) {
      cached.pid = found.pid
    }
    return found.pid
  }
  return undefined
}

async function inspectTerminalViaRust(
  transport: HarpiaTransport,
  ptyId: string,
  explicitPid?: number
): Promise<{
  ptyId: string
  running: boolean
  pid: number | null
  command: string | null
  foregroundProcess: string | null
  hasChildProcesses: boolean
  agentId: string | null
  agentKind: string
  isRunningAgent: boolean
}> {
  const pid = await resolvePtyPid(transport, ptyId, explicitPid)
  const res = asRecord(
    await transport.call('terminal.ext.inspectProcess', {
      ptyId,
      ...(pid !== undefined ? { pid } : {})
    })
  )
  return {
    ptyId: typeof res.ptyId === 'string' && res.ptyId ? res.ptyId : ptyId,
    running: Boolean(res.running),
    pid: typeof res.pid === 'number' ? res.pid : pid ?? null,
    command: typeof res.command === 'string' ? res.command : null,
    foregroundProcess: typeof res.foregroundProcess === 'string' ? res.foregroundProcess : null,
    hasChildProcesses: Boolean(res.hasChildProcesses),
    agentId: typeof res.agentId === 'string' ? res.agentId : null,
    agentKind: typeof res.agentKind === 'string' && res.agentKind ? res.agentKind : 'shell',
    isRunningAgent: Boolean(res.isRunningAgent)
  }
}

function buildAgentCommandForId(agentId: string, prompt?: string): string {
  const normalized = agentId.trim().toLowerCase()
  const base =
    normalized === 'claude'
      ? 'claude'
      : normalized === 'codex'
        ? 'codex'
        : normalized === 'antigravity' || normalized === 'agy'
          ? 'agy'
          : normalized === 'gemini'
            ? 'gemini'
            : normalized === 'opencode'
              ? 'opencode'
              : normalized === 'copilot'
                ? 'gh copilot'
                : normalized === 'cursor'
                  ? 'cursor-agent'
                  : normalized || ''
  if (!base) return ''
  if (prompt && prompt.trim()) {
    const escaped = prompt.replace(/'/g, "'\\''")
    return `${base} '${escaped}'`
  }
  return base
}

/**
 * Handles extended terminal, workspace port, filesystem artifact/format, and clipboard RPCs
 * via Harpia Rust core (`terminal.ext.*`, `ports.*`, `files.ext.*`, `clipboard.*`).
 * Returns `null` when `method` is not handled by this module.
 */
export async function handleTerminalAndFilesRpc(
  method: string,
  params: Record<string, unknown>,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  const p = asRecord(params)

  switch (method) {
    // 1. Terminal extended RPCs
    case 'terminal.split': {
      try {
        const direction = extractString(p, 'direction') || 'right'
        const workspaceId = extractString(p, 'workspaceId', 'worktreeId') || undefined
        const cwd = extractString(p, 'cwd') || undefined
        const cols = extractOptionalNumber(p, 'cols') ?? 120
        const rows = extractOptionalNumber(p, 'rows') ?? 32
        const created = asRecord(
          await transport.call('terminal.create', {
            ...(workspaceId ? { workspaceId } : {}),
            ...(cwd ? { cwd } : {}),
            cols,
            rows
          })
        )
        const id = extractString(created, 'id', 'terminalId', 'ptyId')
        if (id) {
          paneRegistry.set(id, {
            ptyId: id,
            tabId: extractString(p, 'tabId') || undefined,
            leafId: extractString(p, 'leafId') || undefined,
            paneKey: extractString(p, 'paneKey') || undefined,
            worktreeId: workspaceId,
            cwd: extractString(created, 'cwd') || cwd || '~',
            cols,
            rows,
            incarnationId: `inc-${Date.now()}`,
            pid: extractOptionalNumber(created, 'pid'),
            focused: true,
            visible: true
          })
          activeFocusedPtyId = id
        }
        return ok({
          ok: true,
          id,
          ptyId: id,
          direction,
          cwd: extractString(created, 'cwd') || cwd || null
        })
      } catch (e) {
        return err('terminal_split_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.focus': {
      const id = extractString(p, 'ptyId', 'id', 'terminalId', 'paneKey')
      if (id) {
        activeFocusedPtyId = id
        for (const [key, entry] of paneRegistry) {
          entry.focused = key === id || entry.paneKey === id
        }
      }
      return ok({ ok: true, id: id || null, focused: true })
    }

    case 'terminal.show': {
      const id = extractString(p, 'ptyId', 'id', 'terminalId', 'paneKey')
      if (id) {
        const entry = paneRegistry.get(id)
        if (entry) {
          entry.visible = true
        }
      }
      return ok({ ok: true, id: id || null, shown: true })
    }

    case 'terminal.rename': {
      const id = extractString(p, 'ptyId', 'id', 'terminalId', 'paneKey')
      const title = extractString(p, 'title', 'name')
      if (id) {
        paneTitles.set(id, title)
        const entry = paneRegistry.get(id)
        if (entry) {
          entry.title = title
        }
      }
      return ok({ ok: true, id: id || null, title })
    }

    case 'terminal.clearBuffer': {
      const id = extractString(p, 'ptyId', 'id', 'terminalId')
      if (id) {
        await transport.call('terminal.write', { id, data: '\x1b[2J\x1b[3J\x1b[H' }).catch(() => null)
      }
      return ok({ ok: true, id: id || null })
    }

    case 'terminal.inspectProcess': {
      try {
        const ptyId = extractString(p, 'ptyId', 'id', 'terminalId')
        const pid = extractOptionalNumber(p, 'pid')
        const inspected = await inspectTerminalViaRust(transport, ptyId, pid)
        return ok(inspected)
      } catch (e) {
        return err('terminal_inspect_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.agentId': {
      try {
        const ptyId = extractString(p, 'ptyId', 'id', 'terminalId')
        const pid = extractOptionalNumber(p, 'pid')
        const inspected = await inspectTerminalViaRust(transport, ptyId, pid)
        return ok({ agentId: inspected.agentId, agentKind: inspected.agentKind })
      } catch (e) {
        return err('terminal_agent_id_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.agentStatus': {
      try {
        const ptyId = extractString(p, 'ptyId', 'id', 'terminalId')
        const pid = extractOptionalNumber(p, 'pid')
        const inspected = await inspectTerminalViaRust(transport, ptyId, pid)
        return ok({
          status: inspected.isRunningAgent ? 'running' : 'idle',
          agentId: inspected.agentId,
          agentKind: inspected.agentKind,
          running: inspected.running,
          pid: inspected.pid
        })
      } catch (e) {
        return err('terminal_agent_status_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.isRunningAgent': {
      try {
        const ptyId = extractString(p, 'ptyId', 'id', 'terminalId')
        const pid = extractOptionalNumber(p, 'pid')
        const inspected = await inspectTerminalViaRust(transport, ptyId, pid)
        return ok({
          running: inspected.isRunningAgent,
          agentId: inspected.agentId,
          agentKind: inspected.agentKind
        })
      } catch (e) {
        return err('terminal_is_running_agent_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.createAgentSession':
    case 'terminal.ensureAgentSession': {
      try {
        const workspaceId = extractString(p, 'workspaceId', 'worktreeId') || undefined
        const cwd = extractString(p, 'cwd') || undefined
        const agentId = extractString(p, 'agentId', 'agent', 'provider') || 'claude'
        const prompt = extractString(p, 'prompt', 'initialPrompt') || undefined
        const cols = extractOptionalNumber(p, 'cols') ?? 120
        const rows = extractOptionalNumber(p, 'rows') ?? 32

        if (method === 'terminal.ensureAgentSession') {
          const existingList = await listRustTerminals(transport)
          const existing = existingList.find(
            (t) =>
              t.alive !== false &&
              ((workspaceId && t.workspaceId === workspaceId) || (cwd && t.cwd === cwd))
          )
          if (existing) {
            return ok({
              ok: true,
              id: existing.id,
              ptyId: existing.id,
              sessionId: existing.id,
              created: false,
              agentId
            })
          }
        }

        const created = asRecord(
          await transport.call('terminal.create', {
            ...(workspaceId ? { workspaceId } : {}),
            ...(cwd ? { cwd } : {}),
            cols,
            rows
          })
        )
        const id = extractString(created, 'id', 'terminalId', 'ptyId')
        const command = extractString(p, 'command') || buildAgentCommandForId(agentId, prompt)
        if (id && command) {
          await transport.call('terminal.write', { id, data: `${command}\r` }).catch(() => null)
        }
        if (id) {
          paneRegistry.set(id, {
            ptyId: id,
            worktreeId: workspaceId,
            cwd: extractString(created, 'cwd') || cwd || '~',
            cols,
            rows,
            incarnationId: `inc-${Date.now()}`,
            pid: extractOptionalNumber(created, 'pid'),
            title: agentId,
            focused: true,
            visible: true
          })
          paneTitles.set(id, agentId)
        }
        return ok({
          ok: Boolean(id),
          id,
          ptyId: id,
          sessionId: id,
          created: true,
          agentId
        })
      } catch (e) {
        return err('terminal_create_agent_session_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.inferCodexQuestionSkip': {
      try {
        const ptyId = extractString(p, 'ptyId', 'id', 'terminalId')
        if (!ptyId) {
          return ok({ skip: false, reason: 'missing_pty_id' })
        }
        const inspected = await inspectTerminalViaRust(transport, ptyId, extractOptionalNumber(p, 'pid'))
        if (!inspected.running) {
          return ok({ skip: true, reason: 'process_exited' })
        }
        const tail = asRecord(
          await transport.call('terminal.read', { id: ptyId, maxBytes: 4096 }).catch(() => ({}))
        )
        const output = typeof tail.data === 'string' ? tail.data : typeof tail.output === 'string' ? tail.output : ''
        const looksAnswered =
          inspected.agentKind !== 'codex' ||
          /\b(?:working|thinking|running|completed|done)\b/i.test(output.slice(-512))
        return ok({
          skip: looksAnswered && inspected.agentKind !== 'codex',
          agentKind: inspected.agentKind,
          running: inspected.running
        })
      } catch (e) {
        return err('terminal_infer_codex_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.readKittyFile': {
      try {
        const filePath = extractString(p, 'filePath', 'path')
        const maxBytes = extractOptionalNumber(p, 'maxBytes')
        const res = await transport.call('terminal.ext.readKittyFile', {
          filePath,
          ...(maxBytes !== undefined ? { maxBytes } : {})
        })
        return ok(res)
      } catch (e) {
        return err('terminal_read_kitty_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'terminal.resolvePane': {
      const targetId = extractString(p, 'ptyId', 'id', 'terminalId', 'paneKey', 'sessionId')
      const workspaceId = extractString(p, 'workspaceId', 'worktreeId')
      const terminals = await listRustTerminals(transport)
      const matched = terminals.find(
        (t) =>
          (targetId && t.id === targetId) ||
          (workspaceId && t.workspaceId === workspaceId)
      )
      if (!matched) {
        const reg = targetId ? paneRegistry.get(targetId) : undefined
        return ok({
          pane: reg
            ? {
                ptyId: reg.ptyId,
                paneKey: reg.paneKey ?? reg.ptyId,
                worktreeId: reg.worktreeId ?? null,
                cwd: reg.cwd,
                title: paneTitles.get(reg.ptyId) ?? reg.title ?? null,
                focused: activeFocusedPtyId === reg.ptyId
              }
            : null
        })
      }
      const reg = paneRegistry.get(matched.id)
      return ok({
        pane: {
          ptyId: matched.id,
          paneKey: reg?.paneKey ?? matched.id,
          worktreeId: matched.workspaceId ?? reg?.worktreeId ?? null,
          cwd: matched.cwd ?? reg?.cwd ?? '~',
          pid: matched.pid ?? null,
          cols: matched.cols ?? reg?.cols ?? 120,
          rows: matched.rows ?? reg?.rows ?? 32,
          title: paneTitles.get(matched.id) ?? matched.title ?? reg?.title ?? null,
          alive: matched.alive !== false,
          focused: activeFocusedPtyId === matched.id
        }
      })
    }

    case 'terminal.viewClaudeAgent': {
      const terminals = await listRustTerminals(transport)
      for (const term of terminals) {
        const inspected = await inspectTerminalViaRust(transport, term.id, term.pid ?? undefined).catch(
          () => null
        )
        if (inspected?.agentKind === 'claude') {
          activeFocusedPtyId = term.id
          return ok({
            ok: true,
            ptyId: term.id,
            pid: inspected.pid,
            pane: {
              ptyId: term.id,
              worktreeId: term.workspaceId ?? null,
              cwd: term.cwd ?? '~',
              agentKind: 'claude'
            }
          })
        }
      }
      return ok({ ok: false, ptyId: null, pane: null })
    }

    case 'terminal.adoptOrphans': {
      const terminals = await listRustTerminals(transport)
      const adopted = terminals
        .filter((t) => t.alive !== false)
        .map((t) => ({
          id: t.id,
          ptyId: t.id,
          workspaceId: t.workspaceId ?? null,
          cwd: t.cwd ?? '~',
          pid: t.pid ?? null
        }))
      return ok({ adopted })
    }

    case 'terminal.recoverPane': {
      const ptyId = extractString(p, 'ptyId', 'id', 'terminalId')
      if (!ptyId) {
        return ok({ recovered: false, pane: null })
      }
      const terminals = await listRustTerminals(transport)
      const found = terminals.find((t) => t.id === ptyId && t.alive !== false)
      if (!found) {
        return ok({ recovered: false, pane: null })
      }
      return ok({
        recovered: true,
        pane: {
          ptyId: found.id,
          worktreeId: found.workspaceId ?? null,
          cwd: found.cwd ?? '~',
          pid: found.pid ?? null
        }
      })
    }

    // 2. Workspace ports RPCs
    case 'workspacePorts.kill': {
      try {
        const port = extractOptionalNumber(p, 'port')
        if (!port || port <= 0) {
          return err('invalid_params', 'port is required')
        }
        const pid = extractOptionalNumber(p, 'pid')
        const res = await transport.call('ports.kill', {
          port,
          ...(pid !== undefined ? { pid } : {})
        })
        return ok(res)
      } catch (e) {
        return err('ports_kill_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'workspacePorts.probePage': {
      try {
        const port = extractOptionalNumber(p, 'port')
        if (!port || port <= 0) {
          return err('invalid_params', 'port is required')
        }
        const host = extractString(p, 'host') || undefined
        const path = extractString(p, 'path') || undefined
        const raw = asRecord(
          await transport.call('ports.probePage', {
            port,
            ...(host ? { host } : {}),
            ...(path ? { path } : {})
          })
        )
        const reachable = Boolean(raw.reachable)
        const statusCode = typeof raw.statusCode === 'number' ? raw.statusCode : null
        const title = typeof raw.title === 'string' ? raw.title : null
        const contentType = typeof raw.contentType === 'string' ? raw.contentType : null
        const isHtml =
          reachable &&
          (contentType === null ||
            contentType.toLowerCase().includes('text/html') ||
            contentType.toLowerCase().includes('application/xhtml'))
        return ok({
          reachable,
          status: statusCode,
          statusCode,
          title,
          contentType,
          url: typeof raw.url === 'string' ? raw.url : `http://127.0.0.1:${port}${path ?? '/'}`,
          kind: isHtml ? 'page' : 'not-page',
          faviconDataUrl: null
        })
      } catch (e) {
        return err('ports_probe_failed', e instanceof Error ? e.message : String(e))
      }
    }

    // 3. Files extended RPCs
    case 'files.formatText': {
      try {
        const filePath = extractString(p, 'filePath', 'path', 'relativePath')
        const content =
          typeof p.content === 'string'
            ? p.content
            : typeof p.text === 'string'
              ? p.text
              : ''
        const language = extractString(p, 'language', 'languageId') || undefined
        const res = await transport.call('files.ext.formatText', {
          filePath,
          content,
          ...(language ? { language } : {})
        })
        return ok(res)
      } catch (e) {
        return err('files_format_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.list': {
      try {
        const workspaceId = extractString(p, 'workspaceId', 'worktreeId')
        const relativePath = extractString(p, 'relativePath') || undefined
        if (workspaceId) {
          const res = await transport.call('file.listDir', {
            workspaceId,
            ...(relativePath ? { relativePath } : {})
          })
          return ok(Array.isArray(res) ? res : [])
        }
        const dirPath = extractString(p, 'dirPath', 'path')
        if (dirPath) {
          const res = await transport.call('file.browseHostDir', { path: dirPath })
          return ok(res)
        }
        return ok([])
      } catch (e) {
        return err('files_list_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.unwatch': {
      return ok({ ok: true })
    }

    case 'files.writeTerminalArtifact': {
      try {
        const res = await transport.call('terminal.ext.artifactWrite', {
          artifactId: extractString(p, 'artifactId', 'id') || undefined,
          name: extractString(p, 'name', 'fileName') || undefined,
          content: typeof p.content === 'string' ? p.content : '',
          append: Boolean(p.append)
        })
        return ok(res)
      } catch (e) {
        return err('terminal_artifact_write_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.readTerminalArtifact': {
      try {
        const res = await transport.call('terminal.ext.artifactRead', {
          artifactId: extractString(p, 'artifactId', 'id') || undefined,
          path: extractString(p, 'path', 'filePath') || undefined,
          maxBytes: extractOptionalNumber(p, 'maxBytes')
        })
        return ok(res)
      } catch (e) {
        return err('terminal_artifact_read_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.readTerminalArtifactChunk': {
      try {
        const res = await transport.call('terminal.ext.artifactReadChunk', {
          artifactId: extractString(p, 'artifactId', 'id') || undefined,
          path: extractString(p, 'path', 'filePath') || undefined,
          offset: extractOptionalNumber(p, 'offset') ?? 0,
          length: extractOptionalNumber(p, 'length', 'maxBytes') ?? 65536
        })
        return ok(res)
      } catch (e) {
        return err('terminal_artifact_chunk_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.readTerminalArtifactPreview': {
      try {
        const res = await transport.call('terminal.ext.artifactPreview', {
          artifactId: extractString(p, 'artifactId', 'id') || undefined,
          path: extractString(p, 'path', 'filePath') || undefined,
          maxBytes: extractOptionalNumber(p, 'maxBytes')
        })
        return ok(res)
      } catch (e) {
        return err('terminal_artifact_preview_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.resolveTerminalPath': {
      try {
        const res = await transport.call('terminal.ext.resolvePath', {
          path: extractString(p, 'path', 'filePath'),
          cwd: extractString(p, 'cwd') || undefined
        })
        return ok(res)
      } catch (e) {
        return err('terminal_resolve_path_failed', e instanceof Error ? e.message : String(e))
      }
    }

    // 4. Clipboard image RPCs
    case 'clipboard.saveImageAsTempFile': {
      try {
        const res = asRecord(
          await transport.call('clipboard.saveImageAsTempFile', {
            contentBase64: extractString(p, 'contentBase64', 'base64', 'dataUrl'),
            mimeType: extractString(p, 'mimeType') || undefined
          })
        )
        return ok(res)
      } catch (e) {
        return err('clipboard_save_image_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'clipboard.startImageUpload': {
      try {
        const res = await transport.call('clipboard.startImageUpload', {
          expectedBase64Length: extractOptionalNumber(p, 'expectedBase64Length'),
          mimeType: extractString(p, 'mimeType') || undefined
        })
        return ok(res)
      } catch (e) {
        return err('clipboard_upload_start_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'clipboard.appendImageUploadChunk': {
      try {
        const res = await transport.call('clipboard.appendImageUploadChunk', {
          uploadId: extractString(p, 'uploadId'),
          contentBase64: extractString(p, 'contentBase64', 'base64')
        })
        return ok(res)
      } catch (e) {
        return err('clipboard_upload_chunk_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'clipboard.commitImageUpload': {
      try {
        const res = asRecord(
          await transport.call('clipboard.commitImageUpload', {
            uploadId: extractString(p, 'uploadId') || undefined,
            tempPath: extractString(p, 'tempPath', 'filePath') || undefined
          })
        )
        return ok(res)
      } catch (e) {
        return err('clipboard_upload_commit_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'clipboard.abortImageUpload': {
      try {
        const res = await transport.call('clipboard.abortImageUpload', {
          uploadId: extractString(p, 'uploadId')
        })
        return ok(res)
      } catch (e) {
        return err('clipboard_upload_abort_failed', e instanceof Error ? e.message : String(e))
      }
    }

    default:
      return null
  }
}

function readLocalUiStateCache(): Record<string, unknown> {
  try {
    const raw = window.localStorage?.getItem(UI_STATE_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function writeLocalUiStateCache(state: Record<string, unknown>): void {
  try {
    window.localStorage?.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore quota errors.
  }
}

function detectDesktopPlatform(): 'darwin' | 'linux' | 'win32' {
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase()
    if (ua.includes('mac')) return 'darwin'
    if (ua.includes('win')) return 'win32'
  }
  return 'linux'
}

/**
 * Creates Desktop-native overrides for all 10 namespaces in `DESKTOP_API_NAMESPACES`
 * (`pty`, `fs`, `clipboard`, `ui`, `agentStatus`, `agentAwake`, `localhostWorktreeLabels`,
 * `memory`, `keybindings`, `linkPreview`) with zero web-client rejection stubs.
 */
export function createDesktopTerminalAndFsApis(
  transport: HarpiaTransport,
  runtimeClient: TerminalFilesRuntimeClientLike,
  baseApi: Record<string, Record<string, unknown>>,
  tauriInvoke: TauriInvokeFn
): DesktopTerminalAndFsApis {
  // --- Shared Desktop clipboard helpers ---
  const readNativeClipboardImage = async (): Promise<{
    base64: string
    mimeType: string
  } | null> => {
    const inv = tauriInvoke('harpia_clipboard_read_image')
    if (inv) {
      try {
        const res = asRecord(await inv)
        if (typeof res.base64 === 'string' && res.base64.length > 0) {
          return {
            base64: res.base64,
            mimeType: typeof res.mimeType === 'string' && res.mimeType ? res.mimeType : 'image/png'
          }
        }
      } catch {
        // Fall through to navigator clipboard.
      }
    }
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function') {
      try {
        const items = await navigator.clipboard.read()
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'))
          if (imgType) {
            const blob = await item.getType(imgType)
            const bytes = new Uint8Array(await blob.arrayBuffer())
            return { base64: bytesToBase64(bytes), mimeType: imgType }
          }
        }
      } catch {
        // Clipboard permission not granted.
      }
    }
    return null
  }

  let primarySelectionBuffer = ''

  const readClipboardTextSafe = async (): Promise<string> => {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function') {
      try {
        return await navigator.clipboard.readText()
      } catch {
        // Fallback to cached selection buffer.
      }
    }
    return primarySelectionBuffer
  }

  const writeClipboardTextSafe = async (text: string): Promise<void> => {
    primarySelectionBuffer = text
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text)
        return
      } catch {
        // Fallback to execCommand.
      }
    }
    if (typeof document !== 'undefined') {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      try {
        document.execCommand?.('copy')
      } finally {
        document.body.removeChild(textarea)
      }
    }
  }

  // --- 1. PTY Desktop API ---
  const ptyDataListeners = new Set<
    (payload: {
      id: string
      data: string
      seq?: number
      rawLength?: number
    }) => void
  >()
  const ptyExitListeners = new Set<
    (payload: { id: string; code: number; incarnationId?: string }) => void
  >()
  const ptySpawnedListeners = new Set<(payload: PtySessionLifecycle) => void>()

  let ptyOutputSubscribed = false
  let ptyExitSubscribed = false

  const ensurePtyStreamSubscriptions = (): void => {
    if (!ptyOutputSubscribed && typeof transport.subscribe === 'function') {
      ptyOutputSubscribed = true
      transport.subscribe('terminal.output', (ev) => {
        const rec = asRecord(ev.payload)
        const id = extractString(rec, 'id', 'terminalId', 'ptyId')
        const data = typeof rec.data === 'string' ? rec.data : ''
        if (!id || !data) return
        for (const listener of ptyDataListeners) {
          try {
            listener({ id, data, rawLength: data.length })
          } catch {
            // Ignore listener errors.
          }
        }
      })
    }
    if (!ptyExitSubscribed && typeof transport.subscribe === 'function') {
      ptyExitSubscribed = true
      transport.subscribe('terminal.exited', (ev) => {
        const rec = asRecord(ev.payload)
        const id = extractString(rec, 'id', 'terminalId', 'ptyId')
        const code = extractOptionalNumber(rec, 'code', 'exitCode') ?? 0
        if (!id) return
        const reg = paneRegistry.get(id)
        paneRegistry.delete(id)
        for (const listener of ptyExitListeners) {
          try {
            listener({ id, code, ...(reg ? { incarnationId: reg.incarnationId } : {}) })
          } catch {
            // Ignore listener errors.
          }
        }
      })
    }
  }

  const ptyApi: PreloadApi['pty'] = patchNamespace<PreloadApi['pty']>(baseApi.pty, {
    spawn: async (opts: Parameters<PreloadApi['pty']['spawn']>[0]) => {
      ensurePtyStreamSubscriptions()
      const created = asRecord(
        await transport.call('terminal.create', {
          ...(opts.worktreeId ? { workspaceId: opts.worktreeId } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.shellOverride ? { shell: opts.shellOverride } : {}),
          ...(opts.env ? { env: opts.env } : {}),
          cols: opts.cols,
          rows: opts.rows
        })
      )
      const id = extractString(created, 'id', 'terminalId', 'ptyId') || `pty-${Date.now()}`
      const incarnationId = `inc-${Date.now()}`
      const pid = extractOptionalNumber(created, 'pid')
      const cwd = extractString(created, 'cwd') || opts.cwd || '~'

      paneRegistry.set(id, {
        ptyId: id,
        tabId: opts.tabId,
        leafId: opts.leafId,
        worktreeId: opts.worktreeId,
        cwd,
        cols: opts.cols,
        rows: opts.rows,
        incarnationId,
        pid,
        focused: !opts.initiallyHidden,
        visible: !opts.initiallyHidden
      })

      if (opts.command && opts.command.trim()) {
        await transport.call('terminal.write', { id, data: `${opts.command}\r` }).catch(() => null)
      }

      for (const listener of ptySpawnedListeners) {
        try {
          listener({ id, incarnationId })
        } catch {
          // Ignore listener errors.
        }
      }

      return {
        id,
        incarnationId,
        isReattach: false,
        isAlternateScreen: false
      }
    },
    attachPane: async (request: Parameters<PreloadApi['pty']['attachPane']>[0]) => {
      ensurePtyStreamSubscriptions()
      for (const entry of paneRegistry.values()) {
        if (
          entry.tabId === request.tabId &&
          entry.leafId === request.leafId &&
          entry.worktreeId === request.worktreeId
        ) {
          return {
            state: 'attached' as const,
            terminal: {
              id: entry.ptyId,
              incarnationId: entry.incarnationId,
              isReattach: true
            }
          }
        }
      }
      return { state: 'unstarted' as const }
    },
    write: (id: string, data: string) => {
      void transport.call('terminal.write', { id, data }).catch(() => null)
    },
    writeAccepted: async (id: string, data: string) => {
      try {
        await transport.call('terminal.write', { id, data })
        return true
      } catch {
        return false
      }
    },
    resize: (id: string, cols: number, rows: number) => {
      const reg = paneRegistry.get(id)
      if (reg) {
        reg.cols = cols
        reg.rows = rows
      }
      void transport.call('terminal.resize', { id, cols, rows }).catch(() => null)
    },
    claimViewport: (id: string, cols: number, rows: number) => {
      const reg = paneRegistry.get(id)
      if (reg) {
        reg.cols = cols
        reg.rows = rows
      }
      void transport.call('terminal.resize', { id, cols, rows }).catch(() => null)
    },
    reportGeometry: (id: string, cols: number, rows: number) => {
      const reg = paneRegistry.get(id)
      if (reg) {
        reg.cols = cols
        reg.rows = rows
      }
    },
    signal: (id: string, signal: string) => {
      const sigUpper = signal.toUpperCase()
      if (sigUpper === 'SIGINT' || sigUpper === 'INT') {
        void transport.call('terminal.write', { id, data: '\x03' }).catch(() => null)
      } else if (sigUpper === 'SIGKILL' || sigUpper === 'KILL' || sigUpper === 'SIGTERM' || sigUpper === 'TERM') {
        void transport.call('terminal.kill', { id }).catch(() => null)
      }
    },
    clearBuffer: (id: string) => {
      void transport.call('terminal.write', { id, data: '\x1b[2J\x1b[3J\x1b[H' }).catch(() => null)
    },
    resetInputModes: (id: string) => {
      void transport.call('terminal.write', { id, data: '\x1b[?2004l' }).catch(() => null)
    },
    kill: async (id: string) => {
      paneRegistry.delete(id)
      await transport.call('terminal.kill', { id }).catch(() => null)
    },
    killFenced: async (
      request: Parameters<PreloadApi['pty']['killFenced']>[0]
    ): Promise<PtyFencedTerminationOutcome> => {
      const reg = paneRegistry.get(request.id)
      if (reg && request.expectedIncarnationId && reg.incarnationId !== request.expectedIncarnationId) {
        return { outcome: 'refused', reason: 'replaced' }
      }
      if (request.requireNoAgentOwner) {
        const inspected = await inspectTerminalViaRust(transport, request.id).catch(() => null)
        if (inspected?.isRunningAgent) {
          return { outcome: 'refused', reason: 'running_work' }
        }
      }
      paneRegistry.delete(request.id)
      await transport.call('terminal.kill', { id: request.id }).catch(() => null)
      return { outcome: 'ended' }
    },
    sleepAdmitted: async (id: string) => ({
      admitted: true,
      terminalHandle: id
    }),
    getPtyDataListenerCount: () => ptyDataListeners.size,
    hasChildProcesses: async (id: string) => {
      const inspected = await inspectTerminalViaRust(transport, id).catch(() => null)
      return Boolean(inspected?.hasChildProcesses)
    },
    getForegroundProcess: async (id: string) => {
      const inspected = await inspectTerminalViaRust(transport, id).catch(() => null)
      return inspected?.foregroundProcess ?? null
    },
    confirmForegroundProcess: async (id: string) => {
      const inspected = await inspectTerminalViaRust(transport, id).catch(() => null)
      return inspected?.foregroundProcess ?? null
    },
    inspectProcess: async (id: string): Promise<TerminalProcessInspection> => {
      const inspected = await inspectTerminalViaRust(transport, id)
      const result: HostProcessInspection = {
        foregroundProcess: inspected.foregroundProcess,
        hasChildProcesses: inspected.hasChildProcesses,
        childProcessEvidence: inspected.hasChildProcesses ? 'children' : 'no-children',
        runningWork: inspected.isRunningAgent || inspected.hasChildProcesses ? 'running' : 'idle',
        ...(!inspected.hasChildProcesses && !inspected.isRunningAgent ? { idleShellProven: true as const } : {})
      }
      return result
    },
    getCwd: async (id: string) => {
      const reg = paneRegistry.get(id)
      if (reg?.cwd) return reg.cwd
      const terminals = await listRustTerminals(transport)
      return terminals.find((t) => t.id === id)?.cwd ?? '~'
    },
    getSize: async (id: string) => {
      const reg = paneRegistry.get(id)
      if (reg) return { cols: reg.cols, rows: reg.rows }
      const terminals = await listRustTerminals(transport)
      const found = terminals.find((t) => t.id === id)
      return found ? { cols: found.cols ?? 120, rows: found.rows ?? 32 } : null
    },
    listSessions: async (): Promise<PtyListedSession[]> => {
      const terminals = await listRustTerminals(transport)
      return terminals.map((t) => {
        const reg = paneRegistry.get(t.id)
        return {
          id: t.id,
          ...(reg ? { incarnationId: reg.incarnationId } : {}),
          routed: true,
          fencedTermination: true,
          idleFencedTermination: true,
          ...(typeof t.pid === 'number' ? { rootProcessId: t.pid } : {}),
          cwd: t.cwd ?? reg?.cwd ?? '~',
          title: paneTitles.get(t.id) ?? t.title ?? reg?.title ?? 'Terminal',
          ...(t.workspaceId ? { worktreeId: t.workspaceId } : {}),
          ...(reg?.paneKey ? { paneKey: reg.paneKey } : {}),
          agentOwnership: 'unknown'
        }
      })
    },
    hasPty: async (id: string) => {
      if (paneRegistry.has(id)) return true
      const terminals = await listRustTerminals(transport)
      return terminals.some((t) => t.id === id)
    },
    getRendererDeliveryDebugSnapshot: async () => ({
      pendingPtyCount: 0,
      pendingChars: 0,
      maxPendingCharsByPty: 0,
      rendererInFlightPtyCount: 0,
      rendererInFlightChars: 0,
      maxRendererInFlightCharsByPty: 0,
      activeRendererPtyCount: paneRegistry.size,
      flushScheduled: false,
      peakPendingChars: 0,
      peakMaxPendingCharsByPty: 0,
      peakRendererInFlightChars: 0,
      peakMaxRendererInFlightCharsByPty: 0,
      ackGatedFlushSkipCount: 0,
      hiddenDeliveryGatedPtyCount: 0,
      hiddenDeliveryGatedVisiblePtyCount: 0,
      hiddenDeliveryGatedActivePtyCount: 0,
      deliveryInterestPtyCount: ptyDataListeners.size,
      hiddenDeliveryDroppedChars: 0,
      hiddenDeliveryDroppedChunks: 0,
      pendingDroppedChars: 0,
      diagnostics: EMPTY_PTY_MAIN_DELIVERY_DIAGNOSTICS,
      rendererLifecycleResetCount: 0,
      lastLifecycleResetClearedChars: 0,
      rendererPtyDispatcherReady: true,
      rendererDispatcherReadyForcedCount: 0
    }),
    onData: (cb: (data: { id: string; data: string; seq?: number; rawLength?: number }) => void) => {
      ensurePtyStreamSubscriptions()
      ptyDataListeners.add(cb)
      return () => {
        ptyDataListeners.delete(cb)
      }
    },
    onExit: (cb: (data: { id: string; code: number; incarnationId?: string }) => void) => {
      ensurePtyStreamSubscriptions()
      ptyExitListeners.add(cb)
      return () => {
        ptyExitListeners.delete(cb)
      }
    },
    onSpawned: (cb: (data: PtySessionLifecycle) => void) => {
      ptySpawnedListeners.add(cb)
      return () => {
        ptySpawnedListeners.delete(cb)
      }
    },
    management: {
      asyncIoHealth: () => Promise.resolve({ state: 'unsupported' as const }),
      listSessions: async () => {
        const terminals = await listRustTerminals(transport)
        return {
          degraded: false,
          sessions: terminals.map((t) => ({
            sessionId: t.id,
            state: t.alive === false ? ('exited' as const) : ('running' as const),
            shellState: 'ready' as const,
            isAlive: t.alive !== false,
            pid: typeof t.pid === 'number' ? t.pid : null,
            cwd: t.cwd ?? null,
            cols: t.cols ?? 120,
            rows: t.rows ?? 32,
            createdAt: typeof t.createdAtMs === 'number' ? t.createdAtMs : Date.now(),
            protocolVersion: 1
          }))
        }
      },
      killAll: async () => {
        const terminals = await listRustTerminals(transport)
        const killedSessionIds: string[] = []
        for (const t of terminals) {
          await transport.call('terminal.kill', { id: t.id }).catch(() => null)
          paneRegistry.delete(t.id)
          killedSessionIds.push(t.id)
        }
        return {
          killedCount: killedSessionIds.length,
          remainingCount: 0,
          killedSessionIds
        }
      },
      killOne: async ({ sessionId }: { sessionId: string }) => {
        try {
          await transport.call('terminal.kill', { id: sessionId })
          paneRegistry.delete(sessionId)
          return { success: true }
        } catch {
          return { success: false }
        }
      },
      restart: async () => ({ success: true }),
      macTccAttribution: async () => ({
        health: 'intact' as const,
        folderAccessMismatch: null
      }),
      resetFolderAccess: async () => ({ outcome: 'probed' as const, mismatch: null }),
      severedDaemon: async () => ({ severed: null }),
      restartSeveredDaemon: async () => ({
        status: 'refused' as const,
        reason: 'not-severed' as const
      })
    }
  })

  // --- 2. Filesystem Desktop API ---
  type LocalLogTailWatcher = {
    filePath: string
    lastSize: number
    lastIdentity: string
    timer: ReturnType<typeof setInterval>
  }
  const localLogWatchers = new Map<string, LocalLogTailWatcher>()
  const localLogListeners = new Set<(payload: LocalLogTailChangedPayload) => void>()

  type ActiveDownloadTransfer = {
    destinationDir: string
    suggestedName: string
    chunks: Uint8Array[]
  }
  const activeDownloadTransfers = new Map<string, ActiveDownloadTransfer>()

  const pickDestinationDir = async (): Promise<string | null> => {
    const inv = tauriInvoke('harpia_pick_folder', {})
    if (inv) {
      const picked = await inv.catch(() => null)
      return typeof picked === 'string' && picked.trim() ? picked.trim() : null
    }
    return null
  }

  const fsApi: PreloadApi['fs'] = patchNamespace<PreloadApi['fs']>(baseApi.fs, {
    prepareDroppedPaths: async (
      args: Parameters<PreloadApi['fs']['prepareDroppedPaths']>[0]
    ): Promise<PreparedDroppedPaths> => {
      const raw = asRecord(
        await transport.call('files.ext.prepareDroppedPaths', {
          paths: Array.isArray(args?.paths) ? args.paths : []
        })
      )
      const validPaths = Array.isArray(raw.paths)
        ? raw.paths.filter((x): x is string => typeof x === 'string')
        : []
      const rawFailures = Array.isArray(raw.failures) ? raw.failures : []
      const failures = rawFailures.map((item) => {
        const rec = asRecord(item)
        const reason: NativeFileDropRejectionReason =
          rec.reason === 'paths-too-large' ||
          rec.reason === 'too-many-paths' ||
          rec.reason === 'unresolved-paths' ||
          rec.reason === 'temp-copy-failed'
            ? rec.reason
            : 'temp-copy-failed'
        return {
          byteLength: 0,
          pathCount: 1,
          reason,
          target: 'rejected' as const
        }
      })
      return { paths: validPaths, failures }
    },
    saveConvertedImage: async (args: Parameters<PreloadApi['fs']['saveConvertedImage']>[0]) => {
      const res = asRecord(
        await transport.call('clipboard.saveImageAsTempFile', {
          contentBase64: bytesToBase64(args.bytes),
          mimeType: 'image/jpeg'
        })
      )
      return extractString(res, 'filePath', 'path')
    },
    discardConvertedImages: async () => {},
    readPreviewRange: async (args: { url: string; offset: number; length: number }) => {
      if (args.url.startsWith('data:')) {
        const comma = args.url.indexOf(',')
        if (comma >= 0) {
          const decoded = base64ToBytes(args.url.slice(comma + 1))
          return decoded.slice(args.offset, args.offset + args.length)
        }
      }
      const res = asRecord(
        await transport
          .call('terminal.ext.artifactReadChunk', {
            path: args.url,
            offset: args.offset,
            length: args.length
          })
          .catch(() => ({}))
      )
      if (typeof res.content === 'string') {
        return new TextEncoder().encode(res.content)
      }
      return new Uint8Array(0)
    },
    readLocalLogTail: async (
      args: Parameters<PreloadApi['fs']['readLocalLogTail']>[0]
    ): Promise<LocalLogTailReadResult> => {
      const raw = asRecord(
        await transport.call('files.ext.readLocalLogTail', {
          filePath: args.filePath,
          fromByteOffset: args.fromByteOffset
        })
      )
      const fileIdentity = extractString(raw, 'fileIdentity') || args.filePath
      const identityChanged = Boolean(args.expectedIdentity && args.expectedIdentity !== fileIdentity)
      return {
        contentBase64: typeof raw.contentBase64 === 'string' ? raw.contentBase64 : '',
        nextByteOffset: extractOptionalNumber(raw, 'nextByteOffset') ?? args.fromByteOffset,
        fileSize: extractOptionalNumber(raw, 'fileSize') ?? 0,
        fileIdentity,
        hasMore: Boolean(raw.hasMore),
        reset: Boolean(raw.reset) || identityChanged
      }
    },
    startLocalLogTail: async (args: { filePath: string; subscriptionId: string }) => {
      const existing = localLogWatchers.get(args.subscriptionId)
      if (existing) {
        clearInterval(existing.timer)
        localLogWatchers.delete(args.subscriptionId)
      }
      const initial = asRecord(
        await transport
          .call('files.ext.readLocalLogTail', { filePath: args.filePath, maxBytes: 1 })
          .catch(() => ({}))
      )
      const watcher: LocalLogTailWatcher = {
        filePath: args.filePath,
        lastSize: extractOptionalNumber(initial, 'fileSize') ?? 0,
        lastIdentity: extractString(initial, 'fileIdentity'),
        timer: setInterval(() => {
          void transport
            .call<Record<string, unknown>>('files.ext.readLocalLogTail', {
              filePath: args.filePath,
              maxBytes: 1
            })
            .then((nextRaw) => {
              const next = asRecord(nextRaw)
              const nextSize = extractOptionalNumber(next, 'fileSize') ?? 0
              const nextId = extractString(next, 'fileIdentity')
              if (nextId && watcher.lastIdentity && nextId !== watcher.lastIdentity) {
                watcher.lastIdentity = nextId
                watcher.lastSize = nextSize
                for (const fn of localLogListeners) {
                  fn({ subscriptionId: args.subscriptionId, eventType: 'rename' })
                }
              } else if (nextSize !== watcher.lastSize) {
                watcher.lastSize = nextSize
                for (const fn of localLogListeners) {
                  fn({ subscriptionId: args.subscriptionId, eventType: 'change' })
                }
              }
            })
            .catch(() => {})
        }, 1500)
      }
      localLogWatchers.set(args.subscriptionId, watcher)
    },
    stopLocalLogTail: async ({ subscriptionId }: { subscriptionId: string }) => {
      const watcher = localLogWatchers.get(subscriptionId)
      if (watcher) {
        clearInterval(watcher.timer)
        localLogWatchers.delete(subscriptionId)
      }
    },
    onLocalLogTailChanged: (callback: (payload: LocalLogTailChangedPayload) => void) => {
      localLogListeners.add(callback)
      return () => {
        localLogListeners.delete(callback)
      }
    },
    downloadFile: async ({ filePath }: { filePath: string }) => {
      const destDir = await pickDestinationDir()
      if (!destDir) {
        return { canceled: true as const }
      }
      const res = asRecord(
        await transport.call('files.ext.copyDownload', { srcPath: filePath, destDir })
      )
      return {
        canceled: false as const,
        destinationPath: extractString(res, 'destinationPath') || destDir
      }
    },
    downloadFolder: async ({ dirPath }: { dirPath: string }) => {
      const destDir = await pickDestinationDir()
      if (!destDir) {
        return { canceled: true as const }
      }
      const res = asRecord(
        await transport.call('files.ext.copyDownload', { srcPath: dirPath, destDir })
      )
      return {
        canceled: false as const,
        destinationPath: extractString(res, 'destinationPath') || destDir
      }
    },
    saveDownloadedFile: async (args: {
      suggestedName: string
      content: string
      encoding: 'utf8' | 'base64'
    }) => {
      const destDir = await pickDestinationDir()
      if (!destDir) {
        return { canceled: true as const }
      }
      const textContent =
        args.encoding === 'base64'
          ? new TextDecoder().decode(base64ToBytes(args.content))
          : args.content
      const staged = asRecord(
        await transport.call('terminal.ext.artifactWrite', {
          name: args.suggestedName.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'download.txt',
          content: textContent,
          append: false
        })
      )
      const srcPath = extractString(staged, 'path')
      const exported = asRecord(
        await transport.call('files.ext.copyDownload', { srcPath, destDir })
      )
      return {
        canceled: false as const,
        destinationPath: extractString(exported, 'destinationPath') || srcPath
      }
    },
    startDownloadedFile: async ({ suggestedName }: { suggestedName: string }) => {
      const destDir = await pickDestinationDir()
      if (!destDir) {
        return { canceled: true as const }
      }
      const transferId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      activeDownloadTransfers.set(transferId, {
        destinationDir: destDir,
        suggestedName,
        chunks: []
      })
      return {
        canceled: false as const,
        transferId,
        destinationPath: `${destDir}/${suggestedName}`
      }
    },
    appendDownloadedFileChunk: async ({
      transferId,
      contentBase64
    }: {
      transferId: string
      contentBase64: string
    }) => {
      const transfer = activeDownloadTransfers.get(transferId)
      if (!transfer) {
        throw new Error(`Download transfer not found: ${transferId}`)
      }
      transfer.chunks.push(base64ToBytes(contentBase64))
      return { ok: true as const }
    },
    finishDownloadedFile: async ({ transferId }: { transferId: string }) => {
      const transfer = activeDownloadTransfers.get(transferId)
      if (!transfer) {
        throw new Error(`Download transfer not found: ${transferId}`)
      }
      activeDownloadTransfers.delete(transferId)
      const total = transfer.chunks.reduce((acc, c) => acc + c.byteLength, 0)
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of transfer.chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      const safeName = transfer.suggestedName.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'download.bin'
      const staged = asRecord(
        await transport.call('terminal.ext.artifactWrite', {
          name: safeName,
          content: new TextDecoder().decode(merged),
          append: false
        })
      )
      const srcPath = extractString(staged, 'path')
      const exported = asRecord(
        await transport.call('files.ext.copyDownload', {
          srcPath,
          destDir: transfer.destinationDir
        })
      )
      return {
        canceled: false as const,
        destinationPath:
          extractString(exported, 'destinationPath') ||
          `${transfer.destinationDir}/${transfer.suggestedName}`
      }
    },
    cancelDownloadedFile: async ({ transferId }: { transferId: string }) => {
      activeDownloadTransfers.delete(transferId)
      return { ok: true as const }
    },
    importExternalPaths: async (args: { sourcePaths: string[]; destDir: string }) => {
      const results = []
      for (const sourcePath of args.sourcePaths ?? []) {
        try {
          const copied = asRecord(
            await transport.call('files.ext.copyDownload', {
              srcPath: sourcePath,
              destDir: args.destDir
            })
          )
          results.push({
            sourcePath,
            destinationPath: extractString(copied, 'destinationPath') || args.destDir,
            status: 'imported' as const
          })
        } catch (e) {
          results.push({
            sourcePath,
            status: 'failed' as const,
            error: e instanceof Error ? e.message : String(e)
          })
        }
      }
      return { results }
    },
    stageExternalPathsForRuntimeUpload: async ({ sourcePaths }: { sourcePaths: string[] }) => {
      const prepared = asRecord(
        await transport.call('files.ext.prepareDroppedPaths', { paths: sourcePaths ?? [] })
      )
      const items = Array.isArray(prepared.items) ? prepared.items : []
      return {
        sources: items.map((entry) => {
          const rec = asRecord(entry)
          return {
            sourcePath: extractString(rec, 'path'),
            fileName: extractString(rec, 'name'),
            byteLength: extractOptionalNumber(rec, 'size') ?? 0,
            mimeType: extractString(rec, 'mime') || 'application/octet-stream'
          }
        })
      }
    },
    uploadExternalFileToRuntime: async (
      args: Parameters<PreloadApi['fs']['uploadExternalFileToRuntime']>[0]
    ) => {
      const rec = asRecord(args)
      const srcPath = extractString(rec, 'sourcePath', 'filePath')
      const prepared = asRecord(
        await transport.call('files.ext.prepareDroppedPaths', { paths: srcPath ? [srcPath] : [] })
      )
      const first = Array.isArray(prepared.items) ? asRecord(prepared.items[0]) : {}
      return { byteLength: extractOptionalNumber(first, 'size') ?? 0 }
    },
    resolveDroppedPathsForAgent: async ({ paths }: { paths: string[] }) => {
      const prepared = asRecord(
        await transport.call('files.ext.prepareDroppedPaths', { paths: paths ?? [] })
      )
      const resolvedPaths = Array.isArray(prepared.paths)
        ? prepared.paths.filter((x): x is string => typeof x === 'string')
        : []
      const failed = Array.isArray(prepared.failures)
        ? prepared.failures.map((f) => ({
            path: extractString(asRecord(f), 'path'),
            reason: extractString(asRecord(f), 'commonReason', 'reason') || 'missing'
          }))
        : []
      return { resolvedPaths, skipped: [], failed }
    },
    onFsChanged: (
      cb: (payload: {
        worktreePath: string
        events: Array<{
          kind: 'create' | 'update' | 'delete' | 'rename' | 'overflow'
          absolutePath: string
        }>
      }) => void
    ) => {
      if (runtimeClient.onFsChanged && runtimeClient.mapFsChangedPayload) {
        return runtimeClient.onFsChanged((rawPayload) => {
          const mapped = runtimeClient.mapFsChangedPayload?.(rawPayload)
          if (mapped) cb(mapped)
        })
      }
      return () => {}
    }
  })

  // --- 3. Clipboard Desktop API ---
  const clipboardApi: DesktopClipboardApi = {
    readImage: readNativeClipboardImage,
    readText: readClipboardTextSafe,
    writeText: writeClipboardTextSafe,
    saveImageAsTempFile: async ({ contentBase64, mimeType }) => {
      const res = asRecord(
        await transport.call('clipboard.saveImageAsTempFile', {
          contentBase64,
          ...(mimeType ? { mimeType } : {})
        })
      )
      const filePath = extractString(res, 'filePath', 'path')
      return {
        ok: true as const,
        filePath,
        path: filePath,
        mimeType: extractString(res, 'mimeType') || mimeType || 'image/png',
        sizeBytes: extractOptionalNumber(res, 'sizeBytes') ?? 0
      }
    },
    commitImageUpload: async ({ uploadId, tempPath }) => {
      const res = asRecord(
        await transport.call('clipboard.commitImageUpload', {
          ...(uploadId ? { uploadId } : {}),
          ...(tempPath ? { tempPath } : {})
        })
      )
      const filePath = extractString(res, 'filePath', 'path')
      return {
        ok: true as const,
        filePath,
        path: filePath,
        mimeType: extractString(res, 'mimeType') || 'image/png',
        sizeBytes: extractOptionalNumber(res, 'sizeBytes') ?? 0
      }
    }
  }

  // --- 4. UI Desktop API ---
  const maximizeListeners = new Set<(maximized: boolean) => void>()
  const windowActiveListeners = new Set<(active: boolean) => void>()
  const applyHostZoomLevel = (level: number): void => {
    const baseSetZoom = (baseApi.ui as { setZoomLevel?: (l: number) => void } | undefined)?.setZoomLevel
    baseSetZoom?.(level)
    const factor = uiHostZoomFactorFromLevel(level)
    const inv = tauriInvoke('harpia_window_set_zoom', { factor })
    if (inv) {
      void inv.catch(() => {})
    } else if (typeof document !== 'undefined') {
      document.documentElement.style.zoom = Math.abs(factor - 1) < 0.005 ? '' : String(factor)
    }
  }

  const uiApi: PreloadApi['ui'] = patchNamespace<PreloadApi['ui']>(baseApi.ui, {
    get: async () => {
      const res = await runtimeClient.call<{ ui?: Record<string, unknown> }>('ui.get', {})
      const hostUi = res.ok && res.result?.ui ? res.result.ui : {}
      const merged = { ...readLocalUiStateCache(), ...hostUi }
      writeLocalUiStateCache(merged)
      return merged
    },
    set: async (updates: Record<string, unknown>) => {
      const next = { ...readLocalUiStateCache(), ...(updates ?? {}) }
      writeLocalUiStateCache(next)
      await runtimeClient.call('ui.set', updates ?? {})
    },
    setWithAck: async (updates: Record<string, unknown>) => {
      const next = { ...readLocalUiStateCache(), ...(updates ?? {}) }
      writeLocalUiStateCache(next)
      const res = await runtimeClient.call('ui.set', updates ?? {})
      if (!res.ok) {
        throw new Error(res.error?.message ?? 'Failed to persist UI state')
      }
    },
    onStateChanged: (cb: (payload: Record<string, unknown>) => void) =>
      runtimeClient.onUiStateChanged ? runtimeClient.onUiStateChanged(cb) : () => {},
    readClipboardText: readClipboardTextSafe,
    writeClipboardText: writeClipboardTextSafe,
    writeTerminalClipboardText: writeClipboardTextSafe,
    readSelectionClipboardText: readClipboardTextSafe,
    writeSelectionClipboardText: writeClipboardTextSafe,
    clipboardHasImage: async () => {
      const img = await readNativeClipboardImage()
      return img !== null
    },
    readClipboardImageThumbnail: async () => {
      const img = await readNativeClipboardImage()
      if (!img) return null
      return {
        dataUrl: `data:${img.mimeType};base64,${img.base64}`,
        width: 0,
        height: 0
      }
    },
    saveClipboardImageAsTempFile: async (
      args?: Parameters<PreloadApi['ui']['saveClipboardImageAsTempFile']>[0]
    ): Promise<string | null> => {
      let base64 = ''
      let mimeType = 'image/png'
      if (args?.png && args.png.byteLength > 0) {
        base64 = bytesToBase64(args.png)
      } else if (args?.eventImageBytes && args.eventImageBytes.byteLength > 0) {
        base64 = bytesToBase64(args.eventImageBytes)
      } else if (args?.eventImage) {
        const bytes = new Uint8Array(await args.eventImage.arrayBuffer())
        base64 = bytesToBase64(bytes)
        mimeType = args.eventImage.type || 'image/png'
      } else {
        const nativeImg = await readNativeClipboardImage()
        if (!nativeImg) return null
        base64 = nativeImg.base64
        mimeType = nativeImg.mimeType
      }
      if (!base64) return null
      const saved = await clipboardApi.saveImageAsTempFile({ contentBase64: base64, mimeType })
      return saved.filePath || null
    },
    restoreNativeChatPastes: async (paths: string[]) => {
      const prepared = asRecord(
        await transport.call('files.ext.prepareDroppedPaths', { paths: paths ?? [] }).catch(() => ({}))
      )
      const existingSet = new Set(
        Array.isArray(prepared.paths)
          ? prepared.paths.filter((x): x is string => typeof x === 'string')
          : []
      )
      return (paths ?? []).map((p) => {
        const exists = existingSet.has(p)
        return { path: p, kept: exists, exists }
      })
    },
    writeClipboardFile: async (args: { filePath: string } | string) => {
      const filePath = typeof args === 'string' ? args : String(args?.filePath ?? '')
      if (!filePath) return { ok: false, reason: 'empty-path' }
      await writeClipboardTextSafe(filePath)
      return { ok: true }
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
    },
    isWindowActive: async () => (typeof document !== 'undefined' ? document.hasFocus() : true),
    onWindowActiveChanged: (cb: (active: boolean) => void) => {
      windowActiveListeners.add(cb)
      const onFocus = (): void => cb(true)
      const onBlur = (): void => cb(false)
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', onFocus)
        window.addEventListener('blur', onBlur)
      }
      return () => {
        windowActiveListeners.delete(cb)
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('blur', onBlur)
        }
      }
    },
    requestClose: () => {
      void tauriInvoke('harpia_window_close')?.catch(() => {})
    },
    getJiraQuickFilters: async () => {
      const res = await runtimeClient.call<unknown>('ui.getJiraQuickFilters', {})
      if (res.ok && res.result) return res.result as never
      return { statuses: [] } as never
    },
    setJiraQuickFilters: async (state: unknown) => {
      const res = await runtimeClient.call<unknown>(
        'ui.setJiraQuickFilters',
        asRecord(state)
      )
      if (res.ok && res.result) return res.result as never
      return state as never
    },
    getJiraSavedFilters: async () => {
      const res = await runtimeClient.call<unknown>('ui.getJiraSavedFilters', {})
      if (res.ok && res.result) return res.result as never
      return { filters: [], activeFilterId: null } as never
    },
    setJiraSavedFilters: async (state: unknown) => {
      const res = await runtimeClient.call<unknown>(
        'ui.setJiraSavedFilters',
        asRecord(state)
      )
      if (res.ok && res.result) return res.result as never
      return state as never
    }
  })

  // --- 5. AgentStatus Desktop API ---
  const statusSnapshot = new Map<string, AgentStatusIpcPayload>()
  const retiredPaneKeys = new Set<string>()
  const statusSetListeners = new Set<(data: AgentStatusIpcPayload) => void>()
  const statusClearListeners = new Set<(data: AgentStatusClearIpcPayload) => void>()

  const emitClear = (paneKey: string): void => {
    statusSnapshot.delete(paneKey)
    for (const fn of statusClearListeners) {
      try {
        fn({ paneKey })
      } catch {
        // Ignore listener errors.
      }
    }
  }

  const agentStatusApi: PreloadApi['agentStatus'] = {
    onSet: (cb) => {
      statusSetListeners.add(cb)
      return () => {
        statusSetListeners.delete(cb)
      }
    },
    onClear: (cb) => {
      statusClearListeners.add(cb)
      return () => {
        statusClearListeners.delete(cb)
      }
    },
    getSnapshot: async () => Array.from(statusSnapshot.values()),
    inferInterrupt: async (request) => {
      const key = extractString(asRecord(request), 'paneKey')
      if (key && statusSnapshot.has(key)) {
        emitClear(key)
        return true
      }
      return false
    },
    inferQuestionAnswered: async () => false,
    hasVerifiableAgentProcess: async (paneKey: string) => {
      const inspected = await inspectTerminalViaRust(transport, paneKey).catch(() => null)
      return Boolean(inspected?.isRunningAgent)
    },
    onMigrationUnsupported: () => () => {},
    onMigrationUnsupportedClear: () => () => {},
    onLegacyWorkerTerminalRecovery: () => () => {},
    onRestartOffersChanged: () => () => {},
    hasRestartOffers: async () => false,
    getMigrationUnsupportedSnapshot: async (): Promise<MigrationUnsupportedPtyEntry[]> => [],
    drop: (paneKey: string) => {
      emitClear(paneKey)
    },
    dropPersisted: (identity: AgentStatusCacheIdentity) => {
      const existing = statusSnapshot.get(identity.paneKey)
      if (
        existing &&
        existing.receivedAt === identity.receivedAt &&
        existing.stateStartedAt === identity.stateStartedAt
      ) {
        emitClear(identity.paneKey)
      }
    },
    dropPersistedBatch: (identities: readonly AgentStatusCacheIdentity[]) => {
      for (const id of identities) {
        const existing = statusSnapshot.get(id.paneKey)
        if (existing && existing.receivedAt === id.receivedAt) {
          emitClear(id.paneKey)
        }
      }
    },
    reconcileEndedProcess: (paneKey: string) => {
      emitClear(paneKey)
    },
    dropByTabPrefix: (tabId: string) => {
      for (const key of Array.from(statusSnapshot.keys())) {
        if (key.startsWith(tabId)) {
          emitClear(key)
        }
      }
    },
    retirePaneAuthority: (paneKey: string) => {
      retiredPaneKeys.add(paneKey)
      emitClear(paneKey)
    },
    restorePaneAuthority: (paneKey: string) => {
      retiredPaneKeys.delete(paneKey)
    },
    transferPaneAuthority: ({ fromPaneKey, toPaneKey }) => {
      const existing = statusSnapshot.get(fromPaneKey)
      if (existing) {
        statusSnapshot.delete(fromPaneKey)
        const moved: AgentStatusIpcPayload = { ...existing, paneKey: toPaneKey }
        statusSnapshot.set(toPaneKey, moved)
        for (const fn of statusSetListeners) {
          try {
            fn(moved)
          } catch {
            // Ignore listener errors.
          }
        }
      }
    },
    publishListVerdicts: () => {}
  }

  // --- 6. AgentAwake Desktop API ---
  const awakeListeners = new Set<(status: ComputerAwakeStatus) => void>()
  const agentAwakeApi: PreloadApi['agentAwake'] = {
    getStatus: async (): Promise<ComputerAwakeStatus> => {
      const settingsRaw = asRecord(await transport.call('settings.get', {}).catch(() => ({})))
      const entries =
        settingsRaw.entries && typeof settingsRaw.entries === 'object'
          ? asRecord(settingsRaw.entries)
          : settingsRaw
      const mode = normalizeComputerAwakeMode(
        entries.computerAwakeMode,
        typeof entries.keepComputerAwakeWhileAgentsRun === 'boolean'
          ? entries.keepComputerAwakeWhileAgentsRun
          : undefined
      )
      if (mode === 'on') {
        return { mode, active: true }
      }
      if (mode === 'off') {
        return { mode, active: false }
      }
      const terminals = await listRustTerminals(transport)
      const hasLiveTerminal = terminals.some((t) => t.alive !== false)
      return { mode, active: hasLiveTerminal }
    },
    onChanged: (callback: (status: ComputerAwakeStatus) => void) => {
      awakeListeners.add(callback)
      return () => {
        awakeListeners.delete(callback)
      }
    }
  }

  // --- 7. LocalhostWorktreeLabels Desktop API ---
  const localhostWorktreeLabelsApi: PreloadApi['localhostWorktreeLabels'] = {
    register: async (
      route: LocalhostWorktreeLabelRoute
    ): Promise<LocalhostWorktreeLabelResult> => {
      const label = getLocalhostWorktreeHostLabel(route)
      const parsed = parseLoopbackUrlWithPort(route.targetUrl)
      const targetPort = parsed ? Number(parsed.port) : 0
      if (targetPort > 0) {
        const res = asRecord(
          await transport
            .call('terminal.proxy.register', {
              label,
              targetUrl: route.targetUrl,
              targetPort,
              worktreeId: route.worktreeId ?? null,
              repoId: route.repoId ?? null
            })
            .catch(() => ({}))
        )
        const registeredUrl = extractString(res, 'url', 'proxyUrl')
        if (registeredUrl) {
          return { url: registeredUrl, label }
        }
      }
      return { url: route.targetUrl, label }
    }
  }

  // --- 8. Memory Desktop API ---
  const memoryApi: PreloadApi['memory'] = {
    getSnapshot: async (): Promise<MemorySnapshot | null> => {
      const terminals = await listRustTerminals(transport)
      const cpuCores =
        typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
          ? navigator.hardwareConcurrency
          : 4
      const jsMemory = (
        performance as unknown as {
          memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number }
        }
      )?.memory
      const rendererBytes = typeof jsMemory?.usedJSHeapSize === 'number' ? jsMemory.usedJSHeapSize : 0
      const now = Date.now()
      return {
        app: {
          cpu: 0,
          memory: rendererBytes,
          main: { cpu: 0, memory: 0 },
          renderer: { cpu: 0, memory: rendererBytes },
          other: { cpu: 0, memory: 0 },
          history: rendererBytes > 0 ? [rendererBytes] : []
        },
        worktrees: [],
        unattributedTerminalCount: terminals.filter((t) => !t.pid).length,
        host: {
          totalMemory: 0,
          freeMemory: 0,
          availableMemory: 0,
          availableMemorySource: 'free-memory',
          usedMemory: 0,
          memoryUsagePercent: 0,
          cpuCoreCount: cpuCores,
          loadAverage1m: 0
        },
        processMemoryMetric: 'rss',
        totalCpu: 0,
        totalMemory: rendererBytes,
        collectedAt: now
      }
    },
    readPerfNoticeSignals: async (): Promise<PerfNoticeSignals | null> => ({ disk: null }),
    countHiddenBrowserPages: async () => 0,
    resourceWindowVisible: async () =>
      typeof document !== 'undefined' ? document.visibilityState === 'visible' : true,
    onResourceWindowVisibility: (callback: (visible: boolean) => void) => {
      if (typeof document === 'undefined') return () => {}
      const handler = (): void => {
        callback(document.visibilityState === 'visible')
      }
      document.addEventListener('visibilitychange', handler)
      return () => {
        document.removeEventListener('visibilitychange', handler)
      }
    }
  }

  // --- 9. Keybindings Desktop API ---
  const keybindingListeners = new Set<(snapshot: KeybindingFileSnapshot) => void>()
  const baseKeybindings = baseApi.keybindings as PreloadApi['keybindings'] | undefined

  const buildDesktopKeybindingSnapshot = async (): Promise<KeybindingFileSnapshot> => {
    const baseSnap: KeybindingFileSnapshot = baseKeybindings
      ? await baseKeybindings.get()
      : {
          path: 'keybindings.json',
          platform: detectDesktopPlatform(),
          exists: true,
          overrides: {},
          commonOverrides: {},
          platformOverrides: {},
          diagnostics: []
        }
    const settingsRaw = asRecord(await transport.call('settings.get', {}).catch(() => ({})))
    const entries =
      settingsRaw.entries && typeof settingsRaw.entries === 'object'
        ? asRecord(settingsRaw.entries)
        : settingsRaw
    const persisted = entries[KEYBINDINGS_SETTINGS_KEY]
    if (persisted && typeof persisted === 'object' && !Array.isArray(persisted)) {
      const merged = {
        ...baseSnap.commonOverrides,
        ...(persisted as KeybindingFileSnapshot['overrides'])
      }
      return {
        ...baseSnap,
        exists: true,
        commonOverrides: merged,
        overrides: { ...baseSnap.overrides, ...merged }
      }
    }
    return baseSnap
  }

  const keybindingsApi: PreloadApi['keybindings'] = {
    get: buildDesktopKeybindingSnapshot,
    ensureFile: buildDesktopKeybindingSnapshot,
    setAction: async (args: { actionId: KeybindingActionId; bindings: string[] | null }) => {
      const nextSnap = baseKeybindings
        ? await baseKeybindings.setAction(args)
        : await buildDesktopKeybindingSnapshot()
      await transport
        .call('settings.set', {
          key: KEYBINDINGS_SETTINGS_KEY,
          value: nextSnap.commonOverrides
        })
        .catch(() => null)
      for (const fn of keybindingListeners) {
        try {
          fn(nextSnap)
        } catch {
          // Ignore listener errors.
        }
      }
      return nextSnap
    },
    reload: buildDesktopKeybindingSnapshot,
    openFile: async () => {
      const snap = await buildDesktopKeybindingSnapshot()
      if (snap.path) {
        void tauriInvoke('harpia_open_path', { path: snap.path })?.catch(() => {})
      }
      return snap
    },
    revealFile: async () => {
      const snap = await buildDesktopKeybindingSnapshot()
      if (snap.path) {
        void tauriInvoke('harpia_open_in_file_manager', { path: snap.path })?.catch(() => {})
      }
      return snap
    },
    onChanged: (callback: (snapshot: KeybindingFileSnapshot) => void) => {
      keybindingListeners.add(callback)
      const unsubBase = baseKeybindings ? baseKeybindings.onChanged(callback) : () => {}
      return () => {
        keybindingListeners.delete(callback)
        unsubBase()
      }
    }
  }

  // --- 10. LinkPreview Desktop API ---
  const linkPreviewApi: PreloadApi['linkPreview'] = {
    get: async (request: LinkPreviewRequest): Promise<LinkPreviewResult> => {
      const parsedLoopback = parseLoopbackUrlWithPort(request.url)
      if (parsedLoopback) {
        const port = Number(parsedLoopback.port)
        const path = `${parsedLoopback.pathname || '/'}${parsedLoopback.search || ''}`
        const probed = asRecord(
          await transport
            .call('ports.probePage', {
              port,
              host: parsedLoopback.hostname,
              path
            })
            .catch(() => ({}))
        )
        if (probed.reachable && typeof probed.title === 'string' && probed.title.trim()) {
          return {
            kind: 'page',
            preview: {
              url: extractString(probed, 'url') || request.url,
              title: probed.title.trim(),
              description: null,
              siteName: parsedLoopback.host,
              imageDataUrl: null,
              faviconDataUrl: null
            }
          }
        }
        return { kind: 'unavailable' }
      }
      const res = await runtimeClient
        .call<LinkPreviewResult>('linkPreview.get', { url: request.url })
        .catch(() => null)
      if (res?.ok && res.result && res.result.kind === 'page') {
        return res.result
      }
      return { kind: 'unavailable' }
    }
  }

  return {
    pty: ptyApi,
    fs: fsApi,
    clipboard: clipboardApi,
    ui: uiApi,
    agentStatus: agentStatusApi,
    agentAwake: agentAwakeApi,
    localhostWorktreeLabels: localhostWorktreeLabelsApi,
    memory: memoryApi,
    keybindings: keybindingsApi,
    linkPreview: linkPreviewApi
  }
}
