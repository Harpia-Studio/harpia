import type React from 'react'
import { useEffect, useId } from 'react'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { isTuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent-config'
import { lastVerifiedRuntimeStatus } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  NATIVE_CHAT_AUTO_COMPACT_PERCENT_CHOICES,
  NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF,
  normalizeNativeChatAutoCompactConfig,
  resolveAutoCompactThresholdPercent,
  updateAgentAutoCompactPercent
} from '../../../../../shared/settings/native-chat-auto-compact'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { recomputeOn } from '@/lib/recompute-on'
import { translate } from '@/i18n/i18n'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import {
  ensureLocalRuntimeCapabilities,
  subscribeLocalRuntimeCapabilitiesKnown
} from '@/runtime/hosts/capabilities/local-runtime-capabilities'
import { useHostStructuredAgentsVersion } from '@/runtime/native-chat/agent-catalogs/chat-provider-agents'
import {
  loadHostStructuredAgents,
  readHostStructuredAgents
} from '@/runtime/native-chat/agent-catalogs/host-structured-agents'
import {
  useAppStoreWithHostStatuses,
  useRuntimeHostStatusSelector
} from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select'
import { Switch } from '../../ui/switch'
import type { SettingsHostScope } from '../host-scope/settings-host-scope'

const FALLBACK_COMPACT_AGENTS: readonly string[] = [
  'claude',
  'codex',
  'antigravity',
  'copilot',
  'gemini',
  'opencode',
  'grok'
]

const PRIORITY_ORDER: readonly string[] = [
  'claude',
  'codex',
  'antigravity',
  'copilot',
  'gemini',
  'opencode',
  'opencode2',
  'pi',
  'omp',
  'grok'
]

function formatAutoCompactPercent(percent: number, t: Translate = translate): string {
  if (percent <= NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF) {
    return t('components.settings.nativeChat.autoCompactOff', 'Off')
  }
  return `${percent}%`
}

function orderCompactAgents(
  candidates: readonly string[],
  catalogOrder: ReadonlyMap<string, number>
): string[] {
  const unique = [...new Set(candidates)]
  const priorityIndex = new Map(PRIORITY_ORDER.map((id, index) => [id, index]))
  return unique.sort((left, right) => {
    const leftPriority = priorityIndex.get(left)
    const rightPriority = priorityIndex.get(right)
    if (leftPriority !== undefined || rightPriority !== undefined) {
      return (leftPriority ?? Number.MAX_SAFE_INTEGER) - (rightPriority ?? Number.MAX_SAFE_INTEGER)
    }
    const leftCatalog = catalogOrder.get(left)
    const rightCatalog = catalogOrder.get(right)
    if (leftCatalog !== undefined || rightCatalog !== undefined) {
      return (leftCatalog ?? Number.MAX_SAFE_INTEGER) - (rightCatalog ?? Number.MAX_SAFE_INTEGER)
    }
    return left.localeCompare(right)
  })
}

type NativeChatAutoCompactSettingProps = {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
  /** The host whose chats run automatic threshold compaction. */
  hostScope: SettingsHostScope
  title: string
  description: string
}

export function NativeChatAutoCompactSetting({
  settings,
  updateSettings,
  hostScope,
  title,
  description
}: NativeChatAutoCompactSettingProps): React.JSX.Element {
  const t = useTranslate()
  const headingId = useId()
  const hostAgentsVersion = useHostStructuredAgentsVersion()
  const environmentId =
    hostScope.target.kind === 'environment' ? hostScope.target.environmentId : null
  const executionHostId = environmentId
    ? toRuntimeExecutionHostId(environmentId)
    : LOCAL_EXECUTION_HOST_ID
  const verifiedRemoteStatus = useRuntimeHostStatusSelector(environmentId, (entry) =>
    environmentId ? lastVerifiedRuntimeStatus(entry) : undefined
  )
  const remoteRuntimeId = verifiedRemoteStatus?.runtimeId ?? null
  const remoteCapabilities = verifiedRemoteStatus?.capabilities

  useEffect(() => {
    if (!hostScope.available) {
      return undefined
    }
    if (environmentId === null) {
      let active = true
      const loadLocal = (capabilities: readonly string[] | null): void => {
        if (active) {
          void loadHostStructuredAgents(LOCAL_EXECUTION_HOST_ID, capabilities, null)
        }
      }
      const stopLocal = subscribeLocalRuntimeCapabilitiesKnown(loadLocal)
      void ensureLocalRuntimeCapabilities().then(loadLocal)
      return () => {
        active = false
        stopLocal()
      }
    }
    if (remoteRuntimeId !== null) {
      void loadHostStructuredAgents(executionHostId, remoteCapabilities, remoteRuntimeId)
    }
    return undefined
  }, [environmentId, executionHostId, hostScope.available, remoteCapabilities, remoteRuntimeId])

  const compactAgentIdsKey = useAppStoreWithHostStatuses((_appState, statuses) =>
    recomputeOn([hostAgentsVersion], () => {
      const registered = readHostStructuredAgents(executionHostId, statuses)
      const ids = registered
        ? registered.filter((row) => row.capabilities.compact).map((row) => row.agent)
        : FALLBACK_COMPACT_AGENTS
      return (ids.length > 0 ? ids : FALLBACK_COMPACT_AGENTS).join('\0')
    })
  )

  const config = normalizeNativeChatAutoCompactConfig(settings.nativeChatAutoCompact)
  const disabled = !hostScope.available
  const catalog = getAgentCatalog()
  const catalogLabels = new Map<string, string>(catalog.map((agent) => [agent.id, agent.label]))
  const catalogOrder = new Map<string, number>(catalog.map((agent, index) => [agent.id, index]))

  const registeredIds = compactAgentIdsKey ? compactAgentIdsKey.split('\0') : []
  const configuredIds = Object.keys(config.perAgentThresholdPercent)
  const agents = orderCompactAgents(
    [...FALLBACK_COMPACT_AGENTS, ...registeredIds, ...configuredIds],
    catalogOrder
  )

  return (
    <div data-settings-row="" className="space-y-3 py-3">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-0.5">
          <div id={headingId} className="text-sm font-medium">
            {title}
          </div>
          <div className="text-xs text-muted-foreground">{description}</div>
        </div>
        <Switch
          checked={config.enabled}
          disabled={disabled}
          aria-label={t(
            'components.settings.nativeChat.autoCompactGlobalToggleLabel',
            'Toggle automatic context compaction'
          )}
          onCheckedChange={(checked) => {
            updateSettings({
              nativeChatAutoCompact: {
                ...config,
                enabled: checked
              }
            })
          }}
        />
      </div>
      {config.enabled ? (
        <div
          role="region"
          aria-labelledby={headingId}
          className="scrollbar-sleek max-h-64 overflow-y-auto rounded-md border border-border/60 bg-background/40 px-3 divide-y divide-border/50"
        >
          {agents.map((agentId) => {
            const label = catalogLabels.get(agentId) ?? agentId
            const effective =
              resolveAutoCompactThresholdPercent(config, agentId) ??
              NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF
            const choices: readonly number[] = (
              NATIVE_CHAT_AUTO_COMPACT_PERCENT_CHOICES as readonly number[]
            ).includes(effective)
              ? NATIVE_CHAT_AUTO_COMPACT_PERCENT_CHOICES
              : [
                  NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF,
                  effective,
                  ...NATIVE_CHAT_AUTO_COMPACT_PERCENT_CHOICES.filter(
                    (choice) => choice !== NATIVE_CHAT_AUTO_COMPACT_PERCENT_OFF
                  )
                ]
            return (
              <div key={agentId} className="flex items-center justify-between gap-4 py-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  {isTuiAgent(agentId) ? <AgentIcon agent={agentId} size={16} /> : null}
                  <span className="truncate text-sm font-medium">{label}</span>
                </div>
                <Select
                  value={String(effective)}
                  disabled={disabled}
                  onValueChange={(value) => {
                    if (disabled) {
                      return
                    }
                    const next = updateAgentAutoCompactPercent(config, agentId, Number(value))
                    updateSettings({ nativeChatAutoCompact: next })
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="min-w-24"
                    aria-label={t(
                      'components.settings.nativeChat.autoCompactAgentAriaLabel',
                      'Auto-compact threshold for {{agent}}',
                      { agent: label }
                    )}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {choices.map((choice) => (
                      <SelectItem key={choice} value={String(choice)}>
                        {formatAutoCompactPercent(choice, t)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
