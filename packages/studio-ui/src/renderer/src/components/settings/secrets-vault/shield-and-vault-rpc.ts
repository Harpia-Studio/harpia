import type { AgentSecretSandboxStatus } from '../../../../../shared/agent-secrets/agent-secret-sandbox'

const POSIX_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export type ShieldMode = 'soft-scrub' | 'hard-os' | 'disabled'

export type ShieldModeStatus = {
  mode: ShieldMode
  softScrubEnabled: boolean
  hardOsEnabled: boolean
  hooksInstalled: boolean
  rollbackSafe: boolean
}

export type VaultEnvBulkImportScope = 'global' | 'project' | 'folder'

export type VaultEnvBulkImportParams = {
  raw?: string
  filePath?: string
  scope: VaultEnvBulkImportScope
  projectId?: string
  folderScope?: string
  overwrite?: boolean
}

export type VaultEnvBulkImportResult = {
  importedCount: number
  updatedCount: number
  skippedCount: number
  names: string[]
  errors: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isShieldMode(value: unknown): value is ShieldMode {
  return value === 'soft-scrub' || value === 'hard-os' || value === 'disabled'
}

function parseShieldModeStatus(value: unknown): ShieldModeStatus | null {
  if (!isRecord(value) || !isShieldMode(value.mode)) {
    return null
  }
  return {
    mode: value.mode,
    softScrubEnabled: Boolean(value.softScrubEnabled),
    hardOsEnabled: Boolean(value.hardOsEnabled),
    hooksInstalled: Boolean(value.hooksInstalled),
    rollbackSafe: value.rollbackSafe !== false
  }
}

function parseNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter((item): item is string => typeof item === 'string')
}

function parseBulkImportResult(value: unknown): VaultEnvBulkImportResult | null {
  if (!isRecord(value)) {
    return null
  }
  return {
    importedCount: parseNonNegativeInt(value.importedCount),
    updatedCount: parseNonNegativeInt(value.updatedCount),
    skippedCount: parseNonNegativeInt(value.skippedCount),
    names: parseStringArray(value.names),
    errors: parseStringArray(value.errors)
  }
}

async function callRuntimeRpc<T>(
  method: string,
  params: Record<string, unknown>,
  parse: (value: unknown) => T | null
): Promise<T> {
  const call = window.api?.runtime?.call
  if (typeof call !== 'function') {
    throw new Error('Harpia runtime RPC bridge is unavailable.')
  }
  const response = await call({ method, params })
  if (!response.ok) {
    throw new Error(response.error?.message || `RPC ${method} failed.`)
  }
  const parsed = parse(response.result)
  if (parsed === null) {
    throw new Error(`Unexpected response payload from ${method}.`)
  }
  return parsed
}

export function deriveShieldModeFromSandboxStatus(
  status: AgentSecretSandboxStatus | null
): ShieldModeStatus {
  const softScrubEnabled = status?.config?.softScrubEnabled ?? true
  const hardOsEnabled = Boolean(status?.enabled)
  const mode: ShieldMode = hardOsEnabled
    ? 'hard-os'
    : softScrubEnabled
      ? 'soft-scrub'
      : 'disabled'
  return {
    mode,
    softScrubEnabled,
    hardOsEnabled,
    hooksInstalled: softScrubEnabled || hardOsEnabled,
    rollbackSafe: true
  }
}

export async function getShieldMode(): Promise<ShieldModeStatus> {
  return callRuntimeRpc('policy.shield.getMode', {}, parseShieldModeStatus)
}

export async function setShieldMode(mode: ShieldMode): Promise<ShieldModeStatus> {
  return callRuntimeRpc(
    'policy.shield.setMode',
    { mode, syncHooks: mode !== 'disabled' },
    parseShieldModeStatus
  )
}

export async function bulkImportEnvToVault(
  params: VaultEnvBulkImportParams
): Promise<VaultEnvBulkImportResult> {
  const payload: Record<string, unknown> = {
    scope: params.scope,
    overwrite: Boolean(params.overwrite)
  }
  if (params.raw !== undefined) {
    payload.raw = params.raw
  }
  if (params.filePath !== undefined) {
    payload.filePath = params.filePath
  }
  if (params.projectId !== undefined) {
    payload.projectId = params.projectId
  }
  if (params.folderScope !== undefined) {
    payload.folderScope = params.folderScope
  }
  return callRuntimeRpc('vault.env.bulkImport', payload, parseBulkImportResult)
}

/**
 * Extracts only valid POSIX variable names from pasted .env content for safe preview,
 * aligned with Rust `parse_dotenv_bulk_entries` (UTF-8 BOM strip, flexible `export` whitespace,
 * and case-preserving POSIX names). Secret values are intentionally discarded.
 */
export function parseDotenvPreview(raw: string): {
  names: string[]
  skippedCount: number
} {
  const input = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const seen = new Set<string>()
  let skippedCount = 0

  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const stripped = /^export\s+/.test(line) ? line.replace(/^export\s+/, '') : line
    const eqIndex = stripped.indexOf('=')
    if (eqIndex <= 0) {
      skippedCount += 1
      continue
    }
    const key = stripped.slice(0, eqIndex).trim()
    if (!POSIX_ENV_NAME_RE.test(key)) {
      skippedCount += 1
      continue
    }
    seen.add(key)
  }

  return {
    names: [...seen],
    skippedCount
  }
}

export const extractDotenvVariableNames = parseDotenvPreview
