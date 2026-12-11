import { z } from 'zod'
import type {
  AntigravityAccountRenameResult,
  AntigravityAccountSelectResult,
  AntigravityAccountState,
  AntigravityAccountSummary,
  AntigravityChatSignInStatus
} from '../shared/agent-accounts/antigravity/antigravity-account-types'
import type {
  ClaudeRateLimitAccountsState,
  CodexRateLimitAccountsState
} from '../shared/agent-accounts/managed-account-types'
import { createEmptyRateLimitState } from '../shared/agent-usage/rate-limits/rate-limit-state-factory'
import type { RateLimitState } from '../shared/agent-usage/rate-limits/rate-limit-types'
import type {
  AntigravityChatApiKeyStatus,
  AntigravityChatAuthDetection
} from '../shared/rpc-contract/accounts/antigravity-accounts-params'

export type HarpiaProviderAccountsSnapshot = {
  claude: ClaudeRateLimitAccountsState
  codex: CodexRateLimitAccountsState
  antigravity: AntigravityAccountState
  rateLimits: RateLimitState
}

export function buildEmptyClaudeAccountsState(): ClaudeRateLimitAccountsState {
  return {
    accounts: [],
    activeAccountId: null,
    activeAccountIdsByRuntime: { host: null, wsl: {} }
  }
}

export function buildEmptyCodexAccountsState(): CodexRateLimitAccountsState {
  return {
    accounts: [],
    activeAccountId: null,
    activeAccountIdsByRuntime: { host: null, wsl: {} }
  }
}

export function buildEmptyAccountsSnapshot(): HarpiaProviderAccountsSnapshot {
  return {
    claude: buildEmptyClaudeAccountsState(),
    codex: buildEmptyCodexAccountsState(),
    antigravity: buildAntigravityAccountStateFromRaw([]),
    rateLimits: createEmptyRateLimitState()
  }
}

export function buildAccountsSnapshotFromRaw(rawAccounts: unknown): HarpiaProviderAccountsSnapshot {
  const snapshot = buildEmptyAccountsSnapshot()
  if (!Array.isArray(rawAccounts)) {
    return snapshot
  }
  for (const item of rawAccounts) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const provider = String(rec.provider ?? '').toLowerCase()
    const id = typeof rec.id === 'string' ? rec.id : ''
    if (!id) continue
    const email = typeof rec.email === 'string' ? rec.email : ''
    const displayName = typeof rec.displayName === 'string' ? rec.displayName : undefined
    const createdAt = Number(rec.createdAtMs ?? rec.createdAt ?? 0)
    const updatedAt = Number(rec.updatedAtMs ?? rec.updatedAt ?? createdAt)
    if (provider === 'claude') {
      snapshot.claude.accounts.push({
        id,
        email,
        ...(displayName ? { displayName } : {}),
        createdAt,
        updatedAt
      } as ClaudeRateLimitAccountsState['accounts'][number])
      if (rec.active === true || rec.isActive === true) {
        snapshot.claude.activeAccountId = id
      }
    } else if (provider === 'codex') {
      snapshot.codex.accounts.push({
        id,
        email,
        ...(displayName ? { displayName } : {}),
        createdAt,
        updatedAt
      } as CodexRateLimitAccountsState['accounts'][number])
      if (rec.active === true || rec.isActive === true) {
        snapshot.codex.activeAccountId = id
      }
    }
  }
  return snapshot
}

export function buildAntigravityAccountStateFromRaw(rawAccounts: unknown): AntigravityAccountState {
  const accounts: AntigravityAccountSummary[] = []
  let activeAccountId: string | null = null
  if (Array.isArray(rawAccounts)) {
    for (const item of rawAccounts) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const provider = String(rec.provider ?? '').toLowerCase()
      if (provider && provider !== 'antigravity' && provider !== 'agy') continue
      const id = typeof rec.id === 'string' ? rec.id : ''
      if (!id) continue
      const createdAt = Number(rec.createdAtMs ?? rec.createdAt ?? 0)
      const updatedAt = Number(rec.updatedAtMs ?? rec.updatedAt ?? createdAt)
      accounts.push({
        id,
        email: typeof rec.email === 'string' ? rec.email : null,
        ...(typeof rec.displayName === 'string' ? { displayName: rec.displayName } : {}),
        subject: typeof rec.subject === 'string' ? rec.subject : null,
        authMethod: typeof rec.authMethod === 'string' ? rec.authMethod : 'google',
        createdAt,
        updatedAt
      })
      if (rec.active === true || rec.isActive === true) {
        activeAccountId = id
      }
    }
  }
  return {
    accounts,
    activeAccountId,
    currentAccount: null,
    selectedAccountId: activeAccountId
  }
}

export function buildAntigravitySelectResult(
  rawAccounts: unknown,
  selectedId?: string | null
): AntigravityAccountSelectResult {
  const state = buildAntigravityAccountStateFromRaw(rawAccounts)
  if (selectedId && state.accounts.some((a) => a.id === selectedId)) {
    state.activeAccountId = selectedId
    state.selectedAccountId = selectedId
  }
  return state
}

export function buildAntigravityRenameResult(
  accountId: string,
  displayName: string | null
): AntigravityAccountRenameResult {
  return {
    accountId,
    displayName
  }
}

export function buildEmptyAntigravityChatApiKeyStatus(): AntigravityChatApiKeyStatus {
  return {
    saved: false,
    inEnvironment: false
  }
}

export function buildEmptyAntigravityChatAuthDetection(): AntigravityChatAuthDetection {
  return {
    method: null,
    googleSignIn: { personal: false, business: false },
    apiKey: { available: false, source: null },
    adc: { available: false, project: null },
    liveChats: 0,
    agyVersion: null,
    agySignedOut: true
  }
}

export function buildEmptyAntigravityChatSignInStatus(): AntigravityChatSignInStatus {
  return {
    revision: 0,
    auth: 'unknown',
    flow: null
  }
}

export function buildEmptyWakaTimeStatus() {
  return {
    enabled: false,
    hasApiKey: false,
    hasOAuthToken: false,
    cliInstalled: false,
    todaySeconds: 0,
    paused: false
  }
}

export function buildEmptyCodexResetCreditResult() {
  return {
    outcome: 'noCredit' as const,
    state: createEmptyRateLimitState()
  }
}

// ---------------------------------------------------------------------------
// Zod runtime schemas used by contract tests (TS <-> Rust and bridge ACL)
// ---------------------------------------------------------------------------

export const RateLimitStateSchema = z
  .object({
    claude: z.object({ provider: z.literal('claude') }).passthrough().nullable(),
    codex: z.object({ provider: z.literal('codex') }).passthrough().nullable(),
    antigravity: z.object({ provider: z.literal('antigravity') }).passthrough().nullable()
  })
  .passthrough()

export const ProviderAccountStateSchema = z
  .object({
    accounts: z.array(z.unknown()),
    activeAccountId: z.string().nullable()
  })
  .passthrough()

export const AccountsListContractSchema = z.object({
  claude: ProviderAccountStateSchema,
  codex: ProviderAccountStateSchema,
  rateLimits: RateLimitStateSchema.nullable()
})

export const AntigravityAccountStateContractSchema = z
  .object({
    accounts: z.array(
      z
        .object({
          id: z.string(),
          email: z.string().nullable(),
          subject: z.string().nullable(),
          authMethod: z.string(),
          createdAt: z.number(),
          updatedAt: z.number()
        })
        .passthrough()
    ),
    activeAccountId: z.string().nullable(),
    currentAccount: z.unknown().nullable(),
    selectedAccountId: z.string().nullable()
  })
  .passthrough()

export const AntigravityChatAuthDetectionSchema = z.object({
  method: z.string().nullable(),
  googleSignIn: z.object({ personal: z.boolean(), business: z.boolean() }),
  apiKey: z.object({
    available: z.boolean(),
    source: z.enum(['saved', 'environment']).nullable()
  }),
  adc: z.object({ available: z.boolean(), project: z.string().nullable() }),
  liveChats: z.number(),
  agyVersion: z.string().nullable().optional(),
  agySignedOut: z.boolean().optional()
})

export const AntigravityChatApiKeyStatusSchema = z.object({
  saved: z.boolean(),
  inEnvironment: z.boolean()
})

export const AntigravityChatSignInStatusSchema = z.object({
  revision: z.number(),
  auth: z.enum(['unknown', 'signedIn', 'signedOut']),
  flow: z.unknown().nullable()
})

export const WakaTimeStatusSchema = z
  .object({
    enabled: z.boolean(),
    hasApiKey: z.boolean(),
    hasOAuthToken: z.boolean(),
    cliInstalled: z.boolean(),
    todaySeconds: z.number()
  })
  .passthrough()

export const GitStatusContractSchema = z
  .object({
    branch: z.string(),
    entries: z.array(z.unknown()),
    staged: z.array(z.unknown()).optional(),
    unstaged: z.array(z.unknown()).optional()
  })
  .passthrough()

export const SettingsContractSchema = z
  .object({
    settings: z.record(z.string(), z.unknown())
  })
  .passthrough()
