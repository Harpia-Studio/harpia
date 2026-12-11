export {
  DEFAULT_NATIVE_CHAT_AUTO_COMPACT_THRESHOLDS,
  NATIVE_CHAT_AUTO_COMPACT_MAX_TOKENS,
  NATIVE_CHAT_AUTO_COMPACT_OFF,
  NATIVE_CHAT_AUTO_COMPACT_TOKEN_CHOICES,
  NativeChatAutoCompactThresholdsSchema,
  contextUsageUsedTokens,
  nativeChatAutoCompactThresholdTokens,
  updateNativeChatAutoCompactThreshold,
  type NativeChatAutoCompactSettings,
  type NativeChatAutoCompactThresholds
} from '../native-chat/settings/native-chat-auto-compact'

export const NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF = 0
export const NATIVE_CHAT_AUTO_COMPACT_MIN_PERCENT = 10
export const NATIVE_CHAT_AUTO_COMPACT_MAX_PERCENT = 99
export const NATIVE_CHAT_AUTO_COMPACT_DEFAULT_PERCENT = 80

export const NATIVE_CHAT_AUTO_COMPACT_PERCENT_CHOICES = [0, 60, 70, 80, 85, 90] as const
export type NativeChatAutoCompactPercentChoice =
  (typeof NATIVE_CHAT_AUTO_COMPACT_PERCENT_CHOICES)[number]

/** Per-agent context utilization percentage threshold; 0 disables auto-compact for that agent. */
export type NativeChatAutoCompactAgentPercents = Record<string, number>

export type NativeChatAutoCompactConfig = {
  /** Global toggle for automatic context compaction across native chat agents. */
  enabled: boolean
  /** Default context utilization percentage used when an agent has no explicit override. */
  defaultThresholdPercent: number
  /** Per-agent percentage overrides (0 = Off, 60..90 = trigger threshold). */
  perAgentThresholdPercent: NativeChatAutoCompactAgentPercents
}

export type NativeChatAutoCompactPolicySettings = {
  nativeChatAutoCompact?: NativeChatAutoCompactConfig
}

export const DEFAULT_NATIVE_CHAT_AUTO_COMPACT_CONFIG: NativeChatAutoCompactConfig = {
  enabled: true,
  defaultThresholdPercent: NATIVE_CHAT_AUTO_COMPACT_DEFAULT_PERCENT,
  perAgentThresholdPercent: {}
}

export function getDefaultNativeChatAutoCompactConfig(): NativeChatAutoCompactConfig {
  return {
    enabled: DEFAULT_NATIVE_CHAT_AUTO_COMPACT_CONFIG.enabled,
    defaultThresholdPercent: DEFAULT_NATIVE_CHAT_AUTO_COMPACT_CONFIG.defaultThresholdPercent,
    perAgentThresholdPercent: {}
  }
}

function normalizeThresholdPercent(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const rounded = Math.round(value)
  if (rounded <= NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF) {
    return NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF
  }
  return Math.min(
    NATIVE_CHAT_AUTO_COMPACT_MAX_PERCENT,
    Math.max(NATIVE_CHAT_AUTO_COMPACT_MIN_PERCENT, rounded)
  )
}

export function normalizeNativeChatAutoCompactConfig(
  raw: unknown
): NativeChatAutoCompactConfig {
  const defaults = getDefaultNativeChatAutoCompactConfig()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const record = raw as Record<string, unknown>
  const enabled = typeof record.enabled === 'boolean' ? record.enabled : defaults.enabled
  const defaultThresholdPercent = normalizeThresholdPercent(
    record.defaultThresholdPercent,
    defaults.defaultThresholdPercent
  )
  const rawOverrides = record.perAgentThresholdPercent
  const perAgentThresholdPercent: NativeChatAutoCompactAgentPercents = {}
  if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
    for (const [agentId, value] of Object.entries(rawOverrides)) {
      const trimmed = agentId.trim()
      if (!trimmed || trimmed.length > 64) {
        continue
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        perAgentThresholdPercent[trimmed] = normalizeThresholdPercent(
          value,
          defaultThresholdPercent
        )
      }
    }
  }
  return {
    enabled,
    defaultThresholdPercent,
    perAgentThresholdPercent
  }
}

/** Effective context utilization percentage for `agentId`, or null when disabled. */
export function resolveAutoCompactThresholdPercent(
  config: NativeChatAutoCompactConfig | null | undefined,
  agentId: string
): number | null {
  const normalized = normalizeNativeChatAutoCompactConfig(config)
  if (!normalized.enabled) {
    return null
  }
  const hasOverride = Object.prototype.hasOwnProperty.call(
    normalized.perAgentThresholdPercent,
    agentId
  )
  const threshold = hasOverride
    ? normalized.perAgentThresholdPercent[agentId]
    : normalized.defaultThresholdPercent
  return threshold <= NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF ? null : threshold
}

export function updateAgentAutoCompactPercent(
  current: NativeChatAutoCompactConfig | null | undefined,
  agentId: string,
  percent: number
): NativeChatAutoCompactConfig {
  const normalized = normalizeNativeChatAutoCompactConfig(current)
  const nextPercent = normalizeThresholdPercent(percent, normalized.defaultThresholdPercent)
  const nextMap: NativeChatAutoCompactAgentPercents = { ...normalized.perAgentThresholdPercent }
  if (nextPercent === normalized.defaultThresholdPercent) {
    delete nextMap[agentId]
  } else {
    nextMap[agentId] = nextPercent
  }
  return {
    ...normalized,
    perAgentThresholdPercent: nextMap
  }
}
