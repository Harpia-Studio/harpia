import type { HarpiaTransport } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type {
  AntigravityAccountsApi,
  ClaudeAccountsApi,
  CodexAccountsApi,
  CopilotAccountsApi,
  CursorAccountsApi,
  DeepSeekCredentialsApi,
  GrokAccountsApi,
  MinimaxCredentialsApi,
  ZcodePlanCredentialsApi
} from '../../preload/api/agent-accounts/agent-account-api'
import type { RateLimitsApi } from '../../preload/api/agent-usage/agent-usage-api'
import type {
  AntigravityAccountRenameResult,
  AntigravityAccountSelectResult,
  AntigravityAccountSelectionChange,
  AntigravityAccountState,
  AntigravityChatSignInStartResult,
  AntigravityChatSignInStatus
} from '../../shared/agent-accounts/antigravity/antigravity-account-types'
import type { AntigravityChatAuthConfig } from '../../shared/agent-accounts/antigravity/antigravity-chat-auth-config'
import type {
  ClaudeAccountSelectionChange,
  ClaudeHostRunningSessionsMove,
  ClaudeRateLimitAccountsState,
  CodexRateLimitAccountsState,
  ManagedDataAccountsState
} from '../../shared/agent-accounts/managed-account-types'
import type { DeepSeekCredentialsStatus } from '../../shared/agent-accounts/usage-credentials/deepseek-credentials-status'
import type { MiniMaxCredentialsStatus } from '../../shared/agent-accounts/usage-credentials/minimax-credentials-status'
import type { ZcodePlanCredentialsStatus } from '../../shared/agent-accounts/usage-credentials/zcode-plan-sites'
import { createEmptyRateLimitState } from '../../shared/agent-usage/rate-limits/rate-limit-state-factory'
import type {
  AntigravityTargetUsageRead,
  ClaudeRateLimitResetResult,
  CodexRateLimitResetResult,
  CopilotAccountStatus,
  CursorAccountStatus,
  GrokAccountStatus,
  ProviderRateLimits,
  RateLimitRuntimeTarget,
  RateLimitState,
  RuntimeTargetUsageProvider,
  RuntimeTargetUsageRead
} from '../../shared/agent-usage/rate-limits/rate-limit-types'
import type { AccountUsageUpdate } from '../../shared/agent-usage/rate-limits/rate-limit-usage-updates'
import type {
  AntigravityChatApiKeyStatus,
  AntigravityChatAuthDetection
} from '../../shared/rpc-contract/accounts/antigravity-accounts-params'
import type { SecretAtRestProtection } from '../../shared/secure-storage/secret-at-rest-protection'
import {
  buildAccountsSnapshotFromRaw,
  buildAntigravityAccountStateFromRaw,
  buildAntigravityRenameResult,
  buildAntigravitySelectResult,
  buildEmptyAntigravityChatApiKeyStatus,
  buildEmptyAntigravityChatAuthDetection,
  buildEmptyAntigravityChatSignInStatus,
  buildEmptyClaudeAccountsState,
  buildEmptyCodexAccountsState,
  type HarpiaProviderAccountsSnapshot
} from '../harpia-rpc-contracts'
import {
  normalizeRawAccounts,
  type RuntimeRpcResponse
} from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = [
  'claudeAccounts',
  'codexAccounts',
  'antigravityAccounts',
  'copilotAccounts',
  'cursorAccounts',
  'grokAccounts',
  'opencodeGoCredentials',
  'rateLimits'
] as const

export type AccountsRuntimeClientLike = {
  call: (
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; force?: boolean; expectedConnectionEpoch?: number }
  ) => Promise<RuntimeRpcResponse<unknown>>
  subscribe?: (
    method: string,
    params: unknown,
    callbacks: {
      onResponse: (response: RuntimeRpcResponse<unknown>) => void
      onError?: (error: Error) => void
      onClose?: () => void
    }
  ) => Promise<{ unsubscribe: () => void }>
}

export type DesktopAccountsApis = Pick<
  PreloadApi,
  (typeof DESKTOP_API_NAMESPACES)[number]
> & {
  minimaxCredentials: MinimaxCredentialsApi
  zcodePlanCredentials: ZcodePlanCredentialsApi
  deepseekCredentials: DeepSeekCredentialsApi
}

const RUNTIME_ID = 'harpia-local-runtime'
let rpcCounter = 0

function nextRpcId(): string {
  rpcCounter += 1
  return `accounts-rpc-${rpcCounter}`
}

function ok<TResult>(result: TResult): RuntimeRpcResponse<TResult> {
  return {
    id: nextRpcId(),
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string, data?: unknown): RuntimeRpcResponse<never> {
  return {
    id: nextRpcId(),
    ok: false,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function normalizeRawAccountArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  const rec = asRecord(raw)
  if (Array.isArray(rec.accounts)) return rec.accounts
  return []
}

type RustRateLimitWindow = {
  provider: string
  accountId?: string | null
  remainingPct?: number
  resetAtMs?: number | null
  retryAfterSecs?: number | null
  limited?: boolean
  updatedAtMs?: number
}

const RATE_LIMIT_PROVIDER_TO_STATE_KEY: Record<string, keyof RateLimitState> = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  'opencode-go': 'opencodeGo',
  opencodego: 'opencodeGo',
  kimi: 'kimi',
  minimax: 'minimax',
  grok: 'grok',
  antigravity: 'antigravity',
  agy: 'antigravity',
  cursor: 'cursor',
  copilot: 'copilot',
  zcode: 'zcode',
  glm: 'zcode',
  muse: 'muse',
  deepseek: 'deepseek'
}

const RATE_LIMIT_PROVIDER_CANONICAL: Record<string, ProviderRateLimits['provider']> = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  'opencode-go': 'opencode-go',
  opencodego: 'opencode-go',
  kimi: 'kimi',
  minimax: 'minimax',
  grok: 'grok',
  antigravity: 'antigravity',
  agy: 'antigravity',
  cursor: 'cursor',
  copilot: 'copilot',
  zcode: 'zcode',
  glm: 'zcode',
  muse: 'muse',
  deepseek: 'deepseek'
}

function parseRustRateLimitWindows(raw: unknown): RustRateLimitWindow[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw).windows)
      ? (asRecord(raw).windows as unknown[])
      : []
  const out: RustRateLimitWindow[] = []
  for (const item of list) {
    const rec = asRecord(item)
    const provider = typeof rec.provider === 'string' ? rec.provider.trim().toLowerCase() : ''
    if (!provider) continue
    out.push({
      provider,
      accountId: typeof rec.accountId === 'string' ? rec.accountId : null,
      remainingPct: typeof rec.remainingPct === 'number' ? rec.remainingPct : 100,
      resetAtMs: typeof rec.resetAtMs === 'number' ? rec.resetAtMs : null,
      retryAfterSecs: typeof rec.retryAfterSecs === 'number' ? rec.retryAfterSecs : null,
      limited: rec.limited === true,
      updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : Date.now()
    })
  }
  return out
}

function buildProviderLimitsFromWindow(
  provider: ProviderRateLimits['provider'],
  win: RustRateLimitWindow,
  existing: ProviderRateLimits | null
): ProviderRateLimits {
  const remaining = Math.max(0, Math.min(100, Math.round(win.remainingPct ?? 100)))
  const usedPercent = 100 - remaining
  const updatedAt = win.updatedAtMs ?? Date.now()
  const resetsAt =
    win.resetAtMs ??
    (typeof win.retryAfterSecs === 'number' ? updatedAt + win.retryAfterSecs * 1000 : null)
  const resetDescription =
    typeof win.retryAfterSecs === 'number' && win.retryAfterSecs > 0
      ? `in ${Math.ceil(win.retryAfterSecs / 60)}m`
      : null

  return {
    ...(existing ?? {}),
    provider,
    session: {
      usedPercent,
      windowMinutes: 300,
      resetsAt,
      resetDescription
    },
    weekly: existing?.weekly ?? null,
    updatedAt,
    error: win.limited ? 'Rate limit reached' : null,
    status: 'ok',
    usageMetadata: {
      ...(existing?.usageMetadata ?? {}),
      source: 'live-session',
      lastSuccessfulSource: 'live-session',
      ...(resetsAt !== null ? { retryAtMs: resetsAt } : {})
    }
  }
}

function normalizeRateLimitState(raw: unknown, liveWindows: RustRateLimitWindow[]): RateLimitState {
  const base = createEmptyRateLimitState()
  const rec = asRecord(raw)

  const merged: RateLimitState = {
    ...base,
    claude: (rec.claude as ProviderRateLimits | null | undefined) ?? base.claude,
    codex: (rec.codex as ProviderRateLimits | null | undefined) ?? base.codex,
    gemini: (rec.gemini as ProviderRateLimits | null | undefined) ?? base.gemini,
    opencodeGo: (rec.opencodeGo as ProviderRateLimits | null | undefined) ?? base.opencodeGo,
    kimi: (rec.kimi as ProviderRateLimits | null | undefined) ?? base.kimi,
    minimax: (rec.minimax as ProviderRateLimits | null | undefined) ?? base.minimax,
    grok: (rec.grok as ProviderRateLimits | null | undefined) ?? base.grok,
    antigravity: (rec.antigravity as ProviderRateLimits | null | undefined) ?? base.antigravity,
    cursor: (rec.cursor as ProviderRateLimits | null | undefined) ?? base.cursor,
    copilot: (rec.copilot as ProviderRateLimits | null | undefined) ?? base.copilot,
    zcode: (rec.zcode as ProviderRateLimits | null | undefined) ?? base.zcode,
    muse: (rec.muse as ProviderRateLimits | null | undefined) ?? base.muse,
    deepseek: (rec.deepseek as ProviderRateLimits | null | undefined) ?? base.deepseek,
    minimaxCookieConfigured: Boolean(rec.minimaxCookieConfigured),
    minimaxApiKeyConfigured: Boolean(rec.minimaxApiKeyConfigured),
    opencodeGoApiKeyConfigured: Boolean(rec.opencodeGoApiKeyConfigured),
    grokAuthConfigured: Boolean(rec.grokAuthConfigured),
    cursorAuthConfigured: Boolean(rec.cursorAuthConfigured),
    copilotAuthConfigured: Boolean(rec.copilotAuthConfigured),
    zcodePlanApiKeyConfigured: Boolean(rec.zcodePlanApiKeyConfigured),
    deepseekApiKeyConfigured: Boolean(rec.deepseekApiKeyConfigured),
    claudeTarget:
      rec.claudeTarget && typeof rec.claudeTarget === 'object'
        ? (rec.claudeTarget as RateLimitRuntimeTarget)
        : base.claudeTarget,
    codexTarget:
      rec.codexTarget && typeof rec.codexTarget === 'object'
        ? (rec.codexTarget as RateLimitRuntimeTarget)
        : base.codexTarget,
    antigravityTarget:
      rec.antigravityTarget && typeof rec.antigravityTarget === 'object'
        ? (rec.antigravityTarget as RateLimitRuntimeTarget)
        : base.antigravityTarget,
    inactiveClaudeAccounts: Array.isArray(rec.inactiveClaudeAccounts)
      ? (rec.inactiveClaudeAccounts as RateLimitState['inactiveClaudeAccounts'])
      : base.inactiveClaudeAccounts,
    inactiveCodexAccounts: Array.isArray(rec.inactiveCodexAccounts)
      ? (rec.inactiveCodexAccounts as RateLimitState['inactiveCodexAccounts'])
      : base.inactiveCodexAccounts,
    antigravityAccounts: Array.isArray(rec.antigravityAccounts)
      ? (rec.antigravityAccounts as RateLimitState['antigravityAccounts'])
      : base.antigravityAccounts
  }

  for (const win of liveWindows) {
    const stateKey = RATE_LIMIT_PROVIDER_TO_STATE_KEY[win.provider]
    const canonical = RATE_LIMIT_PROVIDER_CANONICAL[win.provider]
    if (!stateKey || !canonical) continue
    const existing = merged[stateKey] as ProviderRateLimits | null
    ;(merged as Record<string, unknown>)[stateKey] = buildProviderLimitsFromWindow(
      canonical,
      win,
      existing
    )
  }

  return merged
}

function isStructuredClaudeState(raw: unknown): raw is ClaudeRateLimitAccountsState {
  const rec = asRecord(raw)
  return Array.isArray(rec.accounts) && 'activeAccountId' in rec
}

function isStructuredCodexState(raw: unknown): raw is CodexRateLimitAccountsState {
  const rec = asRecord(raw)
  return Array.isArray(rec.accounts) && 'activeAccountId' in rec
}

function isStructuredAntigravityState(raw: unknown): raw is AntigravityAccountState {
  const rec = asRecord(raw)
  return Array.isArray(rec.accounts) && 'activeAccountId' in rec && 'selectedAccountId' in rec
}

function isStructuredSnapshot(raw: unknown): raw is HarpiaProviderAccountsSnapshot {
  const rec = asRecord(raw)
  return isStructuredClaudeState(rec.claude) && isStructuredCodexState(rec.codex)
}

async function fetchLiveRateLimitWindows(transport: HarpiaTransport): Promise<RustRateLimitWindow[]> {
  try {
    const raw = await transport.call<unknown>('ratelimit.status', {})
    return parseRustRateLimitWindows(raw)
  } catch {
    return []
  }
}

async function callBridgeOrNull<TResult>(
  transport: HarpiaTransport,
  method: string,
  params: Record<string, unknown> = {}
): Promise<TResult | null> {
  try {
    const res = await transport.call<TResult>(method, params)
    return res ?? null
  } catch {
    return null
  }
}

function formatRuntimeTargetParam(params: Record<string, unknown>): string | undefined {
  if (typeof params.runtimeTarget === 'string' && params.runtimeTarget.trim()) {
    return params.runtimeTarget.trim()
  }
  const target = asRecord(params.target)
  const runtime =
    typeof target.runtime === 'string'
      ? target.runtime
      : typeof params.runtime === 'string'
        ? params.runtime
        : null
  const wslDistro =
    typeof target.wslDistro === 'string'
      ? target.wslDistro
      : typeof params.wslDistro === 'string'
        ? params.wslDistro
        : null
  if (runtime === 'wsl') {
    return wslDistro && wslDistro.trim() ? `wsl:${wslDistro.trim()}` : 'wsl:*'
  }
  if (runtime === 'host') {
    return 'host'
  }
  return undefined
}

async function fetchFullAccountsSnapshot(
  transport: HarpiaTransport,
  params: Record<string, unknown> = {}
): Promise<HarpiaProviderAccountsSnapshot> {
  const [bridgeRes, liveWindows] = await Promise.all([
    callBridgeOrNull<Record<string, unknown>>(transport, 'accounts.bridge.snapshot', params),
    fetchLiveRateLimitWindows(transport)
  ])

  if (bridgeRes && isStructuredSnapshot(bridgeRes)) {
    const antigravity = isStructuredAntigravityState(bridgeRes.antigravity)
      ? bridgeRes.antigravity
      : buildAntigravityAccountStateFromRaw([])
    return {
      claude: bridgeRes.claude,
      codex: bridgeRes.codex,
      antigravity,
      rateLimits: normalizeRateLimitState(bridgeRes.rateLimits, liveWindows)
    }
  }

  const rawAccounts = await transport
    .call<unknown[]>('account.list', {})
    .catch(() => [] as unknown[])
  const fallback = buildAccountsSnapshotFromRaw(
    normalizeRawAccounts(normalizeRawAccountArray(rawAccounts))
  )
  return {
    ...fallback,
    rateLimits: normalizeRateLimitState(fallback.rateLimits, liveWindows)
  }
}

function normalizeProtection(raw: unknown): SecretAtRestProtection | null {
  return raw === 'sealed' || raw === 'plaintext' ? raw : null
}

function normalizeCursorStatus(raw: unknown): CursorAccountStatus {
  const rec = asRecord(raw)
  const credSource = rec.credentialSource
  const normalizedSource: CursorAccountStatus['credentialSource'] =
    credSource === 'keychain' || credSource === 'cli' || credSource === 'desktop'
      ? credSource
      : null
  return {
    signedIn: rec.signedIn === true,
    email: typeof rec.email === 'string' ? rec.email : null,
    displayName: typeof rec.displayName === 'string' ? rec.displayName : null,
    credentialSource: normalizedSource,
    planType: typeof rec.planType === 'string' ? rec.planType : null,
    tokenFresh: rec.tokenFresh === true,
    error: typeof rec.error === 'string' ? rec.error : null
  }
}

function normalizeCopilotStatus(raw: unknown): CopilotAccountStatus {
  const rec = asRecord(raw)
  const src = rec.source
  const normalizedSource: CopilotAccountStatus['source'] =
    src === 'gh-cli' || src === 'cli-cache' || src === 'config' ? src : null
  return {
    signedIn: rec.signedIn === true,
    login: typeof rec.login === 'string' ? rec.login : null,
    host: typeof rec.host === 'string' ? rec.host : null,
    planType: typeof rec.planType === 'string' ? rec.planType : null,
    source: normalizedSource,
    mismatchLogin: typeof rec.mismatchLogin === 'string' ? rec.mismatchLogin : null,
    error: typeof rec.error === 'string' ? rec.error : null
  }
}

function normalizeGrokStatus(raw: unknown): GrokAccountStatus {
  const rec = asRecord(raw)
  return {
    signedIn: rec.signedIn === true,
    email: typeof rec.email === 'string' ? rec.email : null,
    teamId: typeof rec.teamId === 'string' ? rec.teamId : null,
    tokenFresh: rec.tokenFresh === true,
    ...(typeof rec.usageSupported === 'boolean' ? { usageSupported: rec.usageSupported } : {}),
    error: typeof rec.error === 'string' ? rec.error : null
  }
}

function normalizeMiniMaxStatus(raw: unknown): MiniMaxCredentialsStatus {
  const rec = asRecord(raw)
  const cookieConfigured = rec.cookieConfigured === true
  const apiKeyConfigured = rec.apiKeyConfigured === true
  return {
    configured: rec.configured === true || cookieConfigured || apiKeyConfigured,
    cookieConfigured,
    apiKeyConfigured,
    cookieProtection: normalizeProtection(rec.cookieProtection),
    apiKeyProtection: normalizeProtection(rec.apiKeyProtection),
    sessionCookieSupported: rec.sessionCookieSupported !== false
  }
}

function normalizeZcodeStatus(raw: unknown): ZcodePlanCredentialsStatus {
  const rec = asRecord(raw)
  return {
    detailsUnavailable: rec.detailsUnavailable === true,
    apiKeyConfigured: rec.apiKeyConfigured === true,
    zcodeCliConfigured: rec.zcodeCliConfigured === true,
    apiKeyProtection: normalizeProtection(rec.apiKeyProtection)
  }
}

function normalizeDeepSeekStatus(raw: unknown): DeepSeekCredentialsStatus {
  const rec = asRecord(raw)
  return {
    detailsUnavailable: rec.detailsUnavailable === true,
    apiKeyConfigured: rec.apiKeyConfigured === true,
    envKeyConfigured: rec.envKeyConfigured === true,
    apiKeyProtection: normalizeProtection(rec.apiKeyProtection)
  }
}

function normalizeAntigravityChatDetection(raw: unknown): AntigravityChatAuthDetection {
  const rec = asRecord(raw)
  if (!('googleSignIn' in rec) || !('apiKey' in rec) || !('adc' in rec)) {
    return buildEmptyAntigravityChatAuthDetection()
  }
  const google = asRecord(rec.googleSignIn)
  const apiKey = asRecord(rec.apiKey)
  const adc = asRecord(rec.adc)
  const apiSource =
    apiKey.source === 'saved' || apiKey.source === 'environment' ? apiKey.source : null
  const method =
    rec.method === 'oauth-personal' ||
    rec.method === 'oauth-business' ||
    rec.method === 'gemini-api-key' ||
    rec.method === 'agent-platform'
      ? rec.method
      : null
  return {
    method,
    googleSignIn: {
      personal: google.personal === true,
      business: google.business === true
    },
    apiKey: {
      available: apiKey.available === true,
      source: apiSource
    },
    adc: {
      available: adc.available === true,
      project: typeof adc.project === 'string' ? adc.project : null
    },
    liveChats: typeof rec.liveChats === 'number' ? rec.liveChats : 0,
    agyVersion: typeof rec.agyVersion === 'string' ? rec.agyVersion : null,
    agySignedOut: rec.agySignedOut === true
  }
}

function normalizeAntigravityChatSignInStatus(raw: unknown): AntigravityChatSignInStatus {
  const rec = asRecord(raw)
  const auth =
    rec.auth === 'signedIn' || rec.auth === 'signedOut' || rec.auth === 'unknown'
      ? rec.auth
      : 'unknown'
  return {
    revision: typeof rec.revision === 'number' ? rec.revision : 0,
    auth,
    flow: (rec.flow as AntigravityChatSignInStatus['flow']) ?? null,
    ...(typeof rec.invalidation === 'number' ? { invalidation: rec.invalidation } : {})
  }
}

export async function handleAccountsExtendedRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  if (!method.startsWith('accounts.')) {
    return null
  }
  const p = asRecord(params)

  switch (method) {
    case 'accounts.list': {
      try {
        const snapshot = await fetchFullAccountsSnapshot(transport, p)
        return ok(snapshot)
      } catch (e) {
        return err('accounts_list_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'accounts.subscribe': {
      try {
        const snapshot = await fetchFullAccountsSnapshot(transport, p)
        return ok({ type: 'snapshot', snapshot })
      } catch (e) {
        return err('accounts_subscribe_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'accounts.unsubscribe':
    case 'accounts.antigravityLoginUnsubscribe':
      return ok({ ok: true, unsubscribed: true })

    case 'accounts.listData': {
      const provider = typeof p.provider === 'string' ? p.provider : 'opencode'
      const bridgeRes = await callBridgeOrNull<ManagedDataAccountsState>(
        transport,
        'accounts.bridge.listData',
        { provider }
      )
      if (bridgeRes && Array.isArray(bridgeRes.accounts)) {
        return ok(bridgeRes)
      }
      return ok({ accounts: [], activeAccountId: null })
    }

    case 'accounts.addData': {
      const provider = typeof p.provider === 'string' ? p.provider : 'opencode'
      const label = typeof p.label === 'string' ? p.label : ''
      const sourceDataHome = typeof p.sourceDataHome === 'string' ? p.sourceDataHome : ''
      const bridgeRes = await callBridgeOrNull<ManagedDataAccountsState>(
        transport,
        'accounts.bridge.addData',
        { provider, label, sourceDataHome }
      )
      if (bridgeRes && Array.isArray(bridgeRes.accounts)) {
        return ok(bridgeRes)
      }
      return ok({ accounts: [], activeAccountId: null })
    }

    case 'accounts.selectData': {
      const provider = typeof p.provider === 'string' ? p.provider : 'opencode'
      const accountId = typeof p.accountId === 'string' ? p.accountId : null
      const bridgeRes = await callBridgeOrNull<ManagedDataAccountsState>(
        transport,
        'accounts.bridge.selectData',
        { provider, accountId }
      )
      if (bridgeRes && Array.isArray(bridgeRes.accounts)) {
        return ok(bridgeRes)
      }
      return ok({ accounts: [], activeAccountId: accountId })
    }

    case 'accounts.removeData': {
      const provider = typeof p.provider === 'string' ? p.provider : 'opencode'
      const accountId = typeof p.accountId === 'string' ? p.accountId : ''
      const bridgeRes = await callBridgeOrNull<ManagedDataAccountsState>(
        transport,
        'accounts.bridge.removeData',
        { provider, accountId }
      )
      if (bridgeRes && Array.isArray(bridgeRes.accounts)) {
        return ok(bridgeRes)
      }
      return ok({ accounts: [], activeAccountId: null })
    }

    case 'accounts.selectClaude': {
      const accountId = typeof p.accountId === 'string' ? p.accountId : null
      const runtimeTarget = formatRuntimeTargetParam(p)
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.select', {
        provider: 'claude',
        accountId,
        ...(runtimeTarget ? { runtimeTarget } : {})
      })
      if (isStructuredClaudeState(bridgeRes)) {
        return ok(bridgeRes)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok(snap.claude)
    }

    case 'accounts.renameClaude': {
      const accountId = String(p.accountId ?? p.id ?? '').trim()
      const displayName = typeof p.displayName === 'string' ? p.displayName : null
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.rename', {
        provider: 'claude',
        accountId,
        displayName
      })
      if (isStructuredClaudeState(bridgeRes)) {
        return ok(bridgeRes)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok(snap.claude)
    }

    case 'accounts.removeClaude': {
      const accountId = String(p.accountId ?? p.id ?? '').trim()
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.remove', {
        provider: 'claude',
        accountId
      })
      if (isStructuredClaudeState(bridgeRes)) {
        return ok(bridgeRes)
      }
      if (accountId) {
        await transport.call('account.remove', { id: accountId }).catch(() => null)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok(snap.claude)
    }

    case 'accounts.selectCodex':
    case 'accounts.selectCodexForTarget': {
      const accountId = typeof p.accountId === 'string' ? p.accountId : null
      const runtimeTarget = formatRuntimeTargetParam(p)
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.select', {
        provider: 'codex',
        accountId,
        ...(runtimeTarget ? { runtimeTarget } : {})
      })
      if (isStructuredCodexState(bridgeRes)) {
        return ok(bridgeRes)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok(snap.codex)
    }

    case 'accounts.renameCodex': {
      const accountId = String(p.accountId ?? p.id ?? '').trim()
      const displayName = typeof p.displayName === 'string' ? p.displayName : null
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.rename', {
        provider: 'codex',
        accountId,
        displayName
      })
      if (isStructuredCodexState(bridgeRes)) {
        return ok(bridgeRes)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok(snap.codex)
    }

    case 'accounts.removeCodex': {
      const accountId = String(p.accountId ?? p.id ?? '').trim()
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.remove', {
        provider: 'codex',
        accountId
      })
      if (isStructuredCodexState(bridgeRes)) {
        return ok(bridgeRes)
      }
      if (accountId) {
        await transport.call('account.remove', { id: accountId }).catch(() => null)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok(snap.codex)
    }

    case 'accounts.consumeCodexResetCredit': {
      const [bridgeRes, liveWindows] = await Promise.all([
        callBridgeOrNull<Record<string, unknown>>(
          transport,
          'accounts.bridge.consumeCodexResetCredit',
          p
        ),
        fetchLiveRateLimitWindows(transport)
      ])
      if (bridgeRes && typeof bridgeRes.outcome === 'string') {
        const result: CodexRateLimitResetResult = {
          outcome: bridgeRes.outcome as CodexRateLimitResetResult['outcome'],
          state: normalizeRateLimitState(bridgeRes.state, liveWindows)
        }
        return ok(result)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok({
        outcome: 'noCredit',
        state: snap.rateLimits ?? createEmptyRateLimitState()
      } satisfies CodexRateLimitResetResult)
    }

    case 'accounts.useClaudeResetGrant': {
      const [bridgeRes, liveWindows] = await Promise.all([
        callBridgeOrNull<Record<string, unknown>>(
          transport,
          'accounts.bridge.useClaudeResetGrant',
          p
        ),
        fetchLiveRateLimitWindows(transport)
      ])
      if (bridgeRes && typeof bridgeRes.outcome === 'string') {
        const result: ClaudeRateLimitResetResult = {
          outcome: bridgeRes.outcome as ClaudeRateLimitResetResult['outcome'],
          state: normalizeRateLimitState(bridgeRes.state, liveWindows)
        }
        return ok(result)
      }
      const snap = await fetchFullAccountsSnapshot(transport)
      return ok({
        outcome: 'ineligible',
        state: snap.rateLimits ?? createEmptyRateLimitState()
      } satisfies ClaudeRateLimitResetResult)
    }

    case 'accounts.antigravityList':
    case 'accounts.antigravityReadCurrent': {
      const runtimeTarget = formatRuntimeTargetParam(p)
      const bridgeRes = await callBridgeOrNull<unknown>(
        transport,
        'accounts.bridge.antigravityState',
        runtimeTarget ? { runtimeTarget } : {}
      )
      if (isStructuredAntigravityState(bridgeRes)) {
        return ok(bridgeRes)
      }
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravityAccountStateFromRaw(normalizeRawAccountArray(raw)))
    }

    case 'accounts.antigravityAddCurrent': {
      const runtimeTarget = formatRuntimeTargetParam(p)
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.add', {
        provider: 'antigravity',
        ...(runtimeTarget ? { runtimeTarget } : {}),
        ...p
      })
      if (isStructuredAntigravityState(bridgeRes)) {
        return ok(bridgeRes)
      }
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravityAccountStateFromRaw(normalizeRawAccountArray(raw)))
    }

    case 'accounts.antigravitySelect': {
      const accountId = typeof p.accountId === 'string' ? p.accountId : null
      const runtimeTarget = formatRuntimeTargetParam(p)
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.select', {
        provider: 'antigravity',
        accountId,
        ...(runtimeTarget ? { runtimeTarget } : {})
      })
      if (isStructuredAntigravityState(bridgeRes)) {
        return ok(bridgeRes as AntigravityAccountSelectResult)
      }
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravitySelectResult(normalizeRawAccountArray(raw), accountId))
    }

    case 'accounts.antigravityRename': {
      const accountId = typeof p.accountId === 'string' ? p.accountId : ''
      const displayName = typeof p.displayName === 'string' ? p.displayName : null
      const bridgeRes = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.rename',
        {
          provider: 'antigravity',
          accountId,
          displayName
        }
      )
      if (bridgeRes && typeof bridgeRes.accountId === 'string') {
        const result: AntigravityAccountRenameResult = {
          accountId: bridgeRes.accountId,
          displayName: typeof bridgeRes.displayName === 'string' ? bridgeRes.displayName : null,
          ...(typeof bridgeRes.resolvedWslDistro === 'string'
            ? { resolvedWslDistro: bridgeRes.resolvedWslDistro }
            : {})
        }
        return ok(result)
      }
      return ok(buildAntigravityRenameResult(accountId, displayName))
    }

    case 'accounts.antigravityRemove': {
      const accountId = String(p.id ?? p.accountId ?? '').trim()
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.remove', {
        provider: 'antigravity',
        accountId
      })
      if (isStructuredAntigravityState(bridgeRes)) {
        return ok(bridgeRes)
      }
      if (accountId) {
        await transport.call('account.remove', { id: accountId }).catch(() => null)
      }
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravityAccountStateFromRaw(normalizeRawAccountArray(raw)))
    }

    case 'accounts.antigravityReorder': {
      const orderedIds = Array.isArray(p.accountIds)
        ? p.accountIds.map(String)
        : Array.isArray(p.orderedIds)
          ? p.orderedIds.map(String)
          : []
      const bridgeRes = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.reorder', {
        provider: 'antigravity',
        orderedIds
      })
      if (isStructuredAntigravityState(bridgeRes)) {
        return ok(bridgeRes)
      }
      await transport
        .call('account.reorder', { provider: 'antigravity', orderedIds })
        .catch(() => null)
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravityAccountStateFromRaw(normalizeRawAccountArray(raw)))
    }

    case 'accounts.antigravityMoveUnheldTerminals': {
      const bridgeRes = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.antigravityMoveUnheldTerminals',
        p
      )
      if (bridgeRes && typeof bridgeRes.moved === 'number') {
        return ok(bridgeRes)
      }
      return ok({ moved: 0, restarted: [], kept: [] })
    }

    case 'accounts.antigravityChatAuthDetect': {
      const bridgeRes = await callBridgeOrNull<unknown>(
        transport,
        'accounts.bridge.antigravityChatAuthDetect',
        {}
      )
      return ok(normalizeAntigravityChatDetection(bridgeRes))
    }

    case 'accounts.antigravityChatAuthGet': {
      const bridgeRes = await callBridgeOrNull<AntigravityChatAuthConfig>(
        transport,
        'accounts.bridge.antigravityChatAuthGet',
        {}
      )
      return ok(bridgeRes && typeof bridgeRes.method === 'string' ? bridgeRes : null)
    }

    case 'accounts.antigravityChatAuthApply': {
      const bridgeRes = await callBridgeOrNull<AntigravityChatAuthConfig>(
        transport,
        'accounts.bridge.antigravityChatAuthApply',
        p
      )
      return ok(bridgeRes && typeof bridgeRes.method === 'string' ? bridgeRes : null)
    }

    case 'accounts.antigravityChatApiKeyStatus': {
      const bridgeRes = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.providerStatus',
        { provider: 'antigravity-chat-api-key' }
      )
      if (bridgeRes && typeof bridgeRes.saved === 'boolean') {
        return ok({
          saved: bridgeRes.saved,
          inEnvironment: bridgeRes.inEnvironment === true
        } satisfies AntigravityChatApiKeyStatus)
      }
      return ok(buildEmptyAntigravityChatApiKeyStatus())
    }

    case 'accounts.antigravityChatApiKeySave': {
      const apiKey = typeof p.apiKey === 'string' ? p.apiKey : ''
      const bridgeRes = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.saveProviderCredential',
        { provider: 'antigravity-chat-api-key', kind: 'apiKey', value: apiKey }
      )
      if (bridgeRes && typeof bridgeRes.saved === 'boolean') {
        return ok({
          saved: bridgeRes.saved,
          inEnvironment: bridgeRes.inEnvironment === true
        } satisfies AntigravityChatApiKeyStatus)
      }
      return ok(buildEmptyAntigravityChatApiKeyStatus())
    }

    case 'accounts.antigravityChatApiKeyClear': {
      const bridgeRes = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.clearProviderCredential',
        { provider: 'antigravity-chat-api-key', kind: 'apiKey' }
      )
      if (bridgeRes && typeof bridgeRes.saved === 'boolean') {
        return ok({
          saved: bridgeRes.saved,
          inEnvironment: bridgeRes.inEnvironment === true
        } satisfies AntigravityChatApiKeyStatus)
      }
      return ok(buildEmptyAntigravityChatApiKeyStatus())
    }

    case 'accounts.antigravityChatSignInStart': {
      const bridgeRes = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.antigravityChatSignInStart',
        p
      )
      if (bridgeRes && typeof bridgeRes.flowId === 'string') {
        const result: AntigravityChatSignInStartResult = {
          flowId: bridgeRes.flowId,
          status: normalizeAntigravityChatSignInStatus(bridgeRes.status)
        }
        return ok(result)
      }
      return ok({ flowId: '', status: buildEmptyAntigravityChatSignInStatus() })
    }

    case 'accounts.antigravityChatSignInCancel': {
      const bridgeRes = await callBridgeOrNull<unknown>(
        transport,
        'accounts.bridge.antigravityChatSignInCancel',
        p
      )
      return ok(normalizeAntigravityChatSignInStatus(bridgeRes))
    }

    case 'accounts.antigravityChatSignInComplete': {
      const bridgeRes = await callBridgeOrNull<unknown>(
        transport,
        'accounts.bridge.antigravityChatSignInComplete',
        p
      )
      return ok(normalizeAntigravityChatSignInStatus(bridgeRes))
    }

    case 'accounts.antigravityChatSignInSubscribe': {
      const bridgeRes = await callBridgeOrNull<unknown>(
        transport,
        'accounts.bridge.antigravityChatSignInStatus',
        {}
      )
      return ok(normalizeAntigravityChatSignInStatus(bridgeRes))
    }

    case 'accounts.antigravityLoginSubscribe': {
      const bridgeRes = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.antigravityLoginRevision',
        {}
      )
      return ok({
        loginRevision: typeof bridgeRes?.loginRevision === 'number' ? bridgeRes.loginRevision : 0
      })
    }

    case 'accounts.providerStatus': {
      const provider = typeof p.provider === 'string' ? p.provider : ''
      const bridgeRes = await callBridgeOrNull<unknown>(
        transport,
        'accounts.bridge.providerStatus',
        { provider }
      )
      return ok(bridgeRes ?? { provider, configured: false })
    }

    case 'accounts.saveProviderCredential': {
      const provider = typeof p.provider === 'string' ? p.provider : ''
      const kind = typeof p.kind === 'string' ? p.kind : p.cookie ? 'cookie' : 'apiKey'
      const value =
        typeof p.value === 'string'
          ? p.value
          : typeof p.apiKey === 'string'
            ? p.apiKey
            : typeof p.cookie === 'string'
              ? p.cookie
              : ''
      try {
        const res = await transport.call('accounts.bridge.saveProviderCredential', {
          provider,
          kind,
          value
        })
        return ok(res)
      } catch (e) {
        return err('save_provider_credential_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'accounts.clearProviderCredential': {
      const provider = typeof p.provider === 'string' ? p.provider : ''
      const kind = typeof p.kind === 'string' ? p.kind : undefined
      try {
        const res = await transport.call('accounts.bridge.clearProviderCredential', {
          provider,
          ...(kind ? { kind } : {})
        })
        return ok(res)
      } catch (e) {
        return err('clear_provider_credential_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'accounts.add':
    case 'accounts.reauthenticate': {
      const provider = typeof p.provider === 'string' ? p.provider : ''
      try {
        const res = await transport.call(
          method === 'accounts.reauthenticate' ? 'accounts.bridge.reauth' : 'accounts.bridge.add',
          { ...p, provider }
        )
        return ok(res)
      } catch (e) {
        return err('accounts_add_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'accounts.cancelLogin': {
      const provider = typeof p.provider === 'string' ? p.provider : ''
      const res = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.cancelLogin',
        { provider }
      )
      return ok({ cancelled: res?.cancelled === true })
    }

    case 'accounts.pendingLoginUrl': {
      const provider = typeof p.provider === 'string' ? p.provider : ''
      const res = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.pendingLoginUrl',
        { provider }
      )
      return ok({ url: typeof res?.url === 'string' ? res.url : null })
    }

    default:
      return null
  }
}

export function createDesktopAccountsApis(
  transport: HarpiaTransport,
  runtimeClient?: AccountsRuntimeClientLike
): DesktopAccountsApis {
  const rateLimitListeners = new Set<(state: RateLimitState) => void>()
  const usageUpdateListeners = new Set<(updates: AccountUsageUpdate[]) => void>()
  const codexPendingUrlListeners = new Set<(url: string | null) => void>()
  const claudeSelectedElsewhereListeners = new Set<
    (change: ClaudeAccountSelectionChange) => void
  >()
  const agySelectedElsewhereListeners = new Set<
    (change: AntigravityAccountSelectionChange) => void
  >()
  const forgottenCodexStalePanes = new Set<string>()
  const codexPaneLanes = new Map<string, string>()

  let lastRateLimitState: RateLimitState | null = null
  let lastCodexPendingUrl: string | null = null
  let transportUnsubscribers: (() => void)[] = []

  const publishRateLimits = (next: RateLimitState): void => {
    lastRateLimitState = next
    for (const listener of rateLimitListeners) {
      listener(next)
    }
  }

  const publishCodexPendingUrl = (url: string | null): void => {
    if (url === lastCodexPendingUrl) return
    lastCodexPendingUrl = url
    for (const listener of codexPendingUrlListeners) {
      listener(url)
    }
  }

  const readSnapshot = async (
    params: Record<string, unknown> = {}
  ): Promise<HarpiaProviderAccountsSnapshot> => {
    if (runtimeClient) {
      const resp = await runtimeClient.call('accounts.list', params, {
        force: params.refreshUsage === true
      })
      if (resp.ok && isStructuredSnapshot(resp.result)) {
        const liveWindows = await fetchLiveRateLimitWindows(transport)
        const rateLimits = normalizeRateLimitState(resp.result.rateLimits, liveWindows)
        publishRateLimits(rateLimits)
        const antigravity = isStructuredAntigravityState(
          (resp.result as Record<string, unknown>).antigravity
        )
          ? ((resp.result as Record<string, unknown>).antigravity as AntigravityAccountState)
          : buildAntigravityAccountStateFromRaw([])
        return {
          claude: resp.result.claude,
          codex: resp.result.codex,
          antigravity,
          rateLimits
        }
      }
    }
    const snap = await fetchFullAccountsSnapshot(transport, params)
    if (snap.rateLimits) {
      publishRateLimits(snap.rateLimits)
    }
    return snap
  }

  const ensureTransportEvents = (): void => {
    if (transportUnsubscribers.length > 0 || !transport.subscribe) {
      return
    }
    const unsubRateLimit = transport.subscribe('ratelimit.updated', () => {
      void readSnapshot({ refreshUsage: false })
    })
    const unsubAccount = transport.subscribe('account.changed', () => {
      void readSnapshot({ refreshUsage: false })
    })
    transportUnsubscribers = [unsubRateLimit, unsubAccount]
  }

  const maybeTeardownTransportEvents = (): void => {
    if (
      rateLimitListeners.size === 0 &&
      usageUpdateListeners.size === 0 &&
      claudeSelectedElsewhereListeners.size === 0 &&
      agySelectedElsewhereListeners.size === 0
    ) {
      for (const unsub of transportUnsubscribers) {
        unsub()
      }
      transportUnsubscribers = []
    }
  }

  const pollPendingLoginUrl = async (
    provider: 'claude' | 'codex',
    timeoutMs: number
  ): Promise<string | null> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const res = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.pendingLoginUrl',
        { provider }
      )
      const url = typeof res?.url === 'string' && res.url.trim() ? res.url.trim() : null
      if (url) {
        if (provider === 'codex') {
          publishCodexPendingUrl(url)
        }
        return url
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return null
  }

  const claudeAccounts: ClaudeAccountsApi = {
    list: async () => (await readSnapshot({ refreshUsage: false })).claude,
    add: async (args) => {
      const res = await transport.call<unknown>('accounts.bridge.add', {
        provider: 'claude',
        runtime: args?.runtime ?? 'host',
        wslDistro: args?.wslDistro ?? null,
        copyLink: args?.copyLink === true
      })
      if (isStructuredClaudeState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).claude
    },
    cancelPendingLogin: async () => {
      const res = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.cancelLogin',
        { provider: 'claude' }
      )
      return res?.cancelled === true
    },
    reauthenticate: async (args) => {
      const res = await transport.call<unknown>('accounts.bridge.reauth', {
        provider: 'claude',
        accountId: args.accountId,
        copyLink: args.copyLink === true
      })
      if (isStructuredClaudeState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).claude
    },
    waitForSignInLink: () => pollPendingLoginUrl('claude', 5_000),
    remove: async ({ accountId }) => {
      const res = await transport.call<unknown>('accounts.bridge.remove', {
        provider: 'claude',
        accountId
      })
      if (isStructuredClaudeState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).claude
    },
    rename: async ({ accountId, displayName }) => {
      const res = await transport.call<unknown>('accounts.bridge.rename', {
        provider: 'claude',
        accountId,
        displayName
      })
      if (isStructuredClaudeState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).claude
    },
    select: async ({ accountId, runtime, wslDistro }) => {
      const runtimeTarget =
        runtime === 'wsl'
          ? wslDistro && wslDistro.trim()
            ? `wsl:${wslDistro.trim()}`
            : 'wsl:*'
          : 'host'
      const res = await transport.call<unknown>('accounts.bridge.select', {
        provider: 'claude',
        accountId,
        runtimeTarget
      })
      if (isStructuredClaudeState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).claude
    },
    moveUnheldRunningSessions: async ({ change, heldPtyIds }) => {
      const heldCount = Array.isArray(heldPtyIds) ? heldPtyIds.length : 0
      const summary: ClaudeHostRunningSessionsMove = {
        restarting: 0,
        notMoved: Math.max(0, change.runningSessions === 'restart' ? 0 : heldCount)
      }
      return summary
    },
    onSelectedElsewhere: (callback) => {
      claudeSelectedElsewhereListeners.add(callback)
      ensureTransportEvents()
      return () => {
        claudeSelectedElsewhereListeners.delete(callback)
        maybeTeardownTransportEvents()
      }
    }
  }

  const codexAccounts: CodexAccountsApi = {
    list: async () => (await readSnapshot({ refreshUsage: false })).codex,
    add: async (args) => {
      const res = await transport.call<unknown>('accounts.bridge.add', {
        provider: 'codex',
        runtime: args?.runtime ?? 'host',
        wslDistro: args?.wslDistro ?? null
      })
      void pollPendingLoginUrl('codex', 2_000)
      if (isStructuredCodexState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).codex
    },
    cancelPendingLogin: async () => {
      const res = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.cancelLogin',
        { provider: 'codex' }
      )
      publishCodexPendingUrl(null)
      return res?.cancelled === true
    },
    getPendingLoginUrl: async () => {
      const res = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.pendingLoginUrl',
        { provider: 'codex' }
      )
      const url = typeof res?.url === 'string' ? res.url : null
      publishCodexPendingUrl(url)
      return url
    },
    onPendingLoginUrlChanged: (callback) => {
      codexPendingUrlListeners.add(callback)
      return () => {
        codexPendingUrlListeners.delete(callback)
      }
    },
    reauthenticate: async (args) => {
      const res = await transport.call<unknown>('accounts.bridge.reauth', {
        provider: 'codex',
        accountId: args.accountId,
        activateIfSelectionWasEmpty: args.activateIfSelectionWasEmpty === true
      })
      void pollPendingLoginUrl('codex', 2_000)
      if (isStructuredCodexState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).codex
    },
    remove: async ({ accountId }) => {
      const res = await transport.call<unknown>('accounts.bridge.remove', {
        provider: 'codex',
        accountId
      })
      if (isStructuredCodexState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).codex
    },
    rename: async ({ accountId, displayName }) => {
      const res = await transport.call<unknown>('accounts.bridge.rename', {
        provider: 'codex',
        accountId,
        displayName
      })
      if (isStructuredCodexState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).codex
    },
    select: async ({ accountId, runtime, wslDistro }) => {
      const runtimeTarget =
        runtime === 'wsl'
          ? wslDistro && wslDistro.trim()
            ? `wsl:${wslDistro.trim()}`
            : 'wsl:*'
          : 'host'
      const res = await transport.call<unknown>('accounts.bridge.select', {
        provider: 'codex',
        accountId,
        runtimeTarget
      })
      if (isStructuredCodexState(res)) {
        return res
      }
      return (await readSnapshot({ refreshUsage: false })).codex
    },
    listStalePanes: async ({ ptyIds }) => {
      const activeId = (await readSnapshot({ refreshUsage: false })).codex.activeAccountId
      const stale: {
        ptyId: string
        launchAccountId: string | null
        activeAccountId: string | null
      }[] = []
      for (const ptyId of ptyIds) {
        if (forgottenCodexStalePanes.has(ptyId)) continue
        const recorded = codexPaneLanes.get(ptyId)
        if (recorded !== undefined && recorded !== (activeId ?? '')) {
          stale.push({
            ptyId,
            launchAccountId: recorded || null,
            activeAccountId: activeId
          })
        }
      }
      return stale
    },
    listRecordedPaneLanes: async ({ ptyIds }) => {
      const out: Record<string, string> = {}
      for (const ptyId of ptyIds) {
        const lane = codexPaneLanes.get(ptyId)
        if (lane !== undefined) {
          out[ptyId] = lane
        }
      }
      return out
    },
    forgetStalePanes: async ({ ptyIds }) => {
      for (const ptyId of ptyIds) {
        forgottenCodexStalePanes.add(ptyId)
        codexPaneLanes.delete(ptyId)
      }
    }
  }

  const antigravityAccounts: AntigravityAccountsApi = {
    onSelectedElsewhere: (callback) => {
      agySelectedElsewhereListeners.add(callback)
      ensureTransportEvents()
      return () => {
        agySelectedElsewhereListeners.delete(callback)
        maybeTeardownTransportEvents()
      }
    }
  }

  const cursorAccounts: CursorAccountsApi = {
    getStatus: async () => {
      const raw = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.providerStatus', {
        provider: 'cursor'
      })
      return normalizeCursorStatus(raw)
    }
  }

  const copilotAccounts: CopilotAccountsApi = {
    getStatus: async () => {
      const raw = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.providerStatus', {
        provider: 'copilot'
      })
      return normalizeCopilotStatus(raw)
    }
  }

  const grokAccounts: GrokAccountsApi = {
    getStatus: async () => {
      const raw = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.providerStatus', {
        provider: 'grok'
      })
      return normalizeGrokStatus(raw)
    }
  }

  const opencodeGoCredentials: PreloadApi['opencodeGoCredentials'] = {
    getStatus: async () => {
      const raw = await callBridgeOrNull<Record<string, unknown>>(
        transport,
        'accounts.bridge.providerStatus',
        { provider: 'opencode-go' }
      )
      return { apiKeyConfigured: raw?.apiKeyConfigured === true }
    },
    saveApiKey: async (key: string) => {
      const raw = asRecord(
        await transport.call('accounts.bridge.saveProviderCredential', {
          provider: 'opencode-go',
          kind: 'apiKey',
          value: key
        })
      )
      return { apiKeyConfigured: raw.apiKeyConfigured === true }
    },
    clearApiKey: async () => {
      const raw = asRecord(
        await transport.call('accounts.bridge.clearProviderCredential', {
          provider: 'opencode-go',
          kind: 'apiKey'
        })
      )
      return { apiKeyConfigured: raw.apiKeyConfigured === true }
    }
  }

  const minimaxCredentials: MinimaxCredentialsApi = {
    getStatus: async () => {
      const raw = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.providerStatus', {
        provider: 'minimax'
      })
      return normalizeMiniMaxStatus(raw)
    },
    saveCookie: async (cookie: string) => {
      const raw = await transport.call('accounts.bridge.saveProviderCredential', {
        provider: 'minimax',
        kind: 'cookie',
        value: cookie
      })
      return normalizeMiniMaxStatus(raw)
    },
    clearCookie: async () => {
      const raw = await transport.call('accounts.bridge.clearProviderCredential', {
        provider: 'minimax',
        kind: 'cookie'
      })
      return normalizeMiniMaxStatus(raw)
    },
    saveApiKey: async (key: string) => {
      const raw = await transport.call('accounts.bridge.saveProviderCredential', {
        provider: 'minimax',
        kind: 'apiKey',
        value: key
      })
      return normalizeMiniMaxStatus(raw)
    },
    clearApiKey: async () => {
      const raw = await transport.call('accounts.bridge.clearProviderCredential', {
        provider: 'minimax',
        kind: 'apiKey'
      })
      return normalizeMiniMaxStatus(raw)
    }
  }

  const zcodePlanCredentials: ZcodePlanCredentialsApi = {
    getStatus: async () => {
      const raw = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.providerStatus', {
        provider: 'zcode'
      })
      return normalizeZcodeStatus(raw)
    },
    saveApiKey: async (key: string) => {
      const raw = await transport.call('accounts.bridge.saveProviderCredential', {
        provider: 'zcode',
        kind: 'apiKey',
        value: key
      })
      return normalizeZcodeStatus(raw)
    },
    clearApiKey: async () => {
      const raw = await transport.call('accounts.bridge.clearProviderCredential', {
        provider: 'zcode',
        kind: 'apiKey'
      })
      return normalizeZcodeStatus(raw)
    }
  }

  const deepseekCredentials: DeepSeekCredentialsApi = {
    getStatus: async () => {
      const raw = await callBridgeOrNull<unknown>(transport, 'accounts.bridge.providerStatus', {
        provider: 'deepseek'
      })
      return normalizeDeepSeekStatus(raw)
    },
    saveApiKey: async (key: string) => {
      const raw = await transport.call('accounts.bridge.saveProviderCredential', {
        provider: 'deepseek',
        kind: 'apiKey',
        value: key
      })
      return normalizeDeepSeekStatus(raw)
    },
    clearApiKey: async () => {
      const raw = await transport.call('accounts.bridge.clearProviderCredential', {
        provider: 'deepseek',
        kind: 'apiKey'
      })
      return normalizeDeepSeekStatus(raw)
    }
  }

  const readRateLimits = async (
    refreshUsage: boolean,
    refreshProvider?: string,
    displayedAccounts?: readonly RuntimeTargetUsageProvider[]
  ): Promise<RateLimitState> => {
    try {
      const snap = await readSnapshot({
        refreshUsage,
        ...(refreshProvider ? { refreshProvider } : {}),
        ...(displayedAccounts?.length ? { displayedAccounts } : {})
      })
      return snap.rateLimits ?? lastRateLimitState ?? createEmptyRateLimitState()
    } catch {
      return lastRateLimitState ?? createEmptyRateLimitState()
    }
  }

  const rateLimits: RateLimitsApi = {
    get: () => readRateLimits(false),
    refresh: (displayedAccounts) => readRateLimits(true, undefined, displayedAccounts),
    refreshOnOwnerReturn: async () => {
      await readRateLimits(true)
    },
    refreshCodexForTarget: (target) =>
      readRateLimits(true, 'codex', ['codex']).then((state) => ({
        ...state,
        codexTarget: target
      })),
    consumeCodexResetCredit: async () => {
      const [bridgeRes, liveWindows] = await Promise.all([
        callBridgeOrNull<Record<string, unknown>>(
          transport,
          'accounts.bridge.consumeCodexResetCredit',
          { idempotencyKey: `desktop-${Date.now()}` }
        ),
        fetchLiveRateLimitWindows(transport)
      ])
      if (bridgeRes && typeof bridgeRes.outcome === 'string') {
        const state = normalizeRateLimitState(bridgeRes.state, liveWindows)
        publishRateLimits(state)
        return {
          outcome: bridgeRes.outcome as CodexRateLimitResetResult['outcome'],
          state
        }
      }
      return {
        outcome: 'noCredit',
        state: await readRateLimits(false)
      }
    },
    useClaudeResetGrant: async (request) => {
      const [bridgeRes, liveWindows] = await Promise.all([
        callBridgeOrNull<Record<string, unknown>>(
          transport,
          'accounts.bridge.useClaudeResetGrant',
          request
        ),
        fetchLiveRateLimitWindows(transport)
      ])
      if (bridgeRes && typeof bridgeRes.outcome === 'string') {
        const state = normalizeRateLimitState(bridgeRes.state, liveWindows)
        publishRateLimits(state)
        return {
          outcome: bridgeRes.outcome as ClaudeRateLimitResetResult['outcome'],
          state
        }
      }
      return {
        outcome: 'ineligible',
        state: await readRateLimits(false)
      }
    },
    refreshClaudeForTarget: (target) =>
      readRateLimits(true, 'claude', ['claude']).then((state) => ({
        ...state,
        claudeTarget: target
      })),
    fetchInactiveClaudeAccounts: async () => {
      await readRateLimits(true, 'claude', ['claude'])
    },
    fetchInactiveCodexAccounts: async () => {
      await readRateLimits(true, 'codex', ['codex'])
    },
    refreshGrok: () => readRateLimits(true, 'grok'),
    refreshCursor: () => readRateLimits(true, 'cursor'),
    refreshCopilot: () => readRateLimits(true, 'copilot'),
    refreshOpenCodeGo: () => readRateLimits(true, 'opencode-go'),
    refreshZcode: () => readRateLimits(true, 'zcode'),
    refreshDeepSeek: () => readRateLimits(true, 'deepseek'),
    refreshAntigravity: () => readRateLimits(true, 'antigravity'),
    readUsageForRuntimeTarget: async (target, providers, explicit) => {
      const snap = await readSnapshot({
        refreshUsage: explicit === true,
        runtimeTarget:
          target.runtime === 'wsl'
            ? target.wslDistro
              ? `wsl:${target.wslDistro}`
              : 'wsl:*'
            : 'host'
      })
      const result: RuntimeTargetUsageRead = {}
      const claudeActive =
        target.runtime === 'wsl' && target.wslDistro
          ? (snap.claude.activeAccountIdsByRuntime?.wsl?.[target.wslDistro] ?? null)
          : snap.claude.activeAccountId
      const codexActive =
        target.runtime === 'wsl' && target.wslDistro
          ? (snap.codex.activeAccountIdsByRuntime?.wsl?.[target.wslDistro] ?? null)
          : snap.codex.activeAccountId
      if (providers.includes('claude')) {
        result.claude = {
          accountId: claudeActive,
          reading: snap.rateLimits?.claude ?? null
        }
      }
      if (providers.includes('codex')) {
        result.codex = {
          accountId: codexActive,
          reading: snap.rateLimits?.codex ?? null
        }
      }
      return result
    },
    readAntigravityUsageForTarget: async (_target, explicit) => {
      const state = await readRateLimits(explicit === true, 'antigravity')
      const result: AntigravityTargetUsageRead = {
        reading: state.antigravity,
        accounts: state.antigravityAccounts ?? []
      }
      return result
    },
    onUpdate: (callback) => {
      rateLimitListeners.add(callback)
      ensureTransportEvents()
      if (lastRateLimitState) {
        callback(lastRateLimitState)
      } else {
        void readRateLimits(false)
      }
      return () => {
        rateLimitListeners.delete(callback)
        maybeTeardownTransportEvents()
      }
    },
    onUsageUpdate: (callback) => {
      usageUpdateListeners.add(callback)
      ensureTransportEvents()
      return () => {
        usageUpdateListeners.delete(callback)
        maybeTeardownTransportEvents()
      }
    }
  }

  return {
    claudeAccounts,
    codexAccounts,
    antigravityAccounts,
    copilotAccounts,
    cursorAccounts,
    grokAccounts,
    opencodeGoCredentials,
    rateLimits,
    minimaxCredentials,
    zcodePlanCredentials,
    deepseekCredentials
  }
}

export { buildEmptyClaudeAccountsState, buildEmptyCodexAccountsState }
