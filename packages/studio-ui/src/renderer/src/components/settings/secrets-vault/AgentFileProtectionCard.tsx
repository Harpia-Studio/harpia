import { useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  FolderLock,
  HelpCircle,
  Lock,
  Plus,
  ShieldCheck,
  ShieldOff,
  Trash2
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { AgentSecretSandboxStatus } from '../../../../../shared/agent-secrets/agent-secret-sandbox'
import {
  createDefaultAgentSecretShieldConfig,
  type AgentSecretShieldConfig,
  type FileProtectionMode,
  type FileProtectionRule
} from '../../../../../shared/agent-secrets/file-protection-rules'
import { SettingsBadge } from '../form-controls/SettingsFormControls'
import {
  deriveShieldModeFromSandboxStatus,
  type ShieldMode,
  type ShieldModeStatus
} from './shield-and-vault-rpc'

type AgentFileProtectionCardProps = {
  shield: AgentSecretSandboxStatus | null
  shieldModeStatus: ShieldModeStatus | null
  saving: boolean
  onSelectMode: (mode: ShieldMode) => Promise<void>
  onUpdateConfig: (patch: Partial<AgentSecretShieldConfig>) => Promise<void>
  onOpenInfo: () => void
}

const MODE_LABELS: Record<FileProtectionMode, string> = {
  'soft-scrub': 'Soft + Scrub',
  hard: 'Hard (OS)',
  allow: 'Allow'
}

type ShieldModeOption = {
  mode: ShieldMode
  titleKey: string
  defaultTitle: string
  badgeKey?: string
  defaultBadge?: string
  descKey: string
  defaultDesc: string
}

const SHIELD_MODE_OPTIONS: readonly ShieldModeOption[] = [
  {
    mode: 'soft-scrub',
    titleKey: 'settings.secretsVault.modeSoftScrubTitle',
    defaultTitle: 'Soft + Scrub',
    badgeKey: 'settings.secretsVault.recommendedBadge',
    defaultBadge: 'Recommended',
    descKey: 'settings.secretsVault.modeSoftScrubDesc',
    defaultDesc:
      'Shields .env & secrets from agent env and scrubs output with zero container overhead.'
  },
  {
    mode: 'hard-os',
    titleKey: 'settings.secretsVault.modeHardOsTitle',
    defaultTitle: 'Surgical Hard OS',
    descKey: 'settings.secretsVault.modeHardOsDesc',
    defaultDesc:
      'Adds OS-level sandbox isolation (Bubblewrap / Seatbelt / AppContainer) around agent execution.'
  },
  {
    mode: 'disabled',
    titleKey: 'settings.secretsVault.modeDisabledTitle',
    defaultTitle: 'Disabled (Safe Rollback)',
    descKey: 'settings.secretsVault.modeDisabledDesc',
    defaultDesc: 'Removes only Harpia-managed hooks and safely preserves all user hooks.'
  }
]

export function AgentFileProtectionCard({
  shield,
  shieldModeStatus,
  saving,
  onSelectMode,
  onUpdateConfig,
  onOpenInfo
}: AgentFileProtectionCardProps): React.JSX.Element {
  const t = useTranslate()
  const config = shield?.config ?? createDefaultAgentSecretShieldConfig()
  const effectiveStatus = shieldModeStatus ?? deriveShieldModeFromSandboxStatus(shield)
  const activeMode = effectiveStatus.mode
  const controlsDisabled = saving || !shield?.config
  const [rulesOpen, setRulesOpen] = useState(true)
  const [homePathsOpen, setHomePathsOpen] = useState(false)
  const [newPattern, setNewPattern] = useState('')
  const [newMode, setNewMode] = useState<FileProtectionMode>('soft-scrub')

  const homeOptions = shield?.homePathOptions ?? []
  const existingHomeOptions = homeOptions.filter((opt) => opt.exists)
  const enabledHomeCount = existingHomeOptions.filter((opt) => opt.enabled).length
  const activeRuleCount = config.fileRules.filter((r) => r.enabled).length

  const updateRule = (id: string, patch: Partial<FileProtectionRule>): void => {
    if (!shield?.config) {
      return
    }
    const nextRules = shield.config.fileRules.map((rule) =>
      rule.id === id ? { ...rule, ...patch } : rule
    )
    void onUpdateConfig({ fileRules: nextRules })
  }

  const removeRule = (id: string): void => {
    if (!shield?.config) {
      return
    }
    const nextRules = shield.config.fileRules.filter((rule) => rule.id !== id)
    void onUpdateConfig({ fileRules: nextRules })
  }

  const addRule = (): void => {
    if (!shield?.config) {
      return
    }
    const pattern = newPattern.trim()
    if (!pattern) {
      return
    }
    const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const nextRule: FileProtectionRule = {
      id,
      pattern,
      mode: newMode,
      enabled: true
    }
    setNewPattern('')
    void onUpdateConfig({ fileRules: [...shield.config.fileRules, nextRule] })
  }

  const toggleHomeSubpath = (subpath: string, enabled: boolean): void => {
    if (!shield?.config) {
      return
    }
    const current = new Set(shield.config.disabledHomeSubpaths)
    if (enabled) {
      current.delete(subpath)
    } else {
      current.add(subpath)
    }
    void onUpdateConfig({ disabledHomeSubpaths: [...current].sort() })
  }

  return (
    <div className="space-y-3 rounded-md border border-border/60 bg-card/50 px-3.5 py-3">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          {activeMode === 'hard-os' ? (
            <Lock className="mt-0.5 size-4 shrink-0 text-[#D9531E]" />
          ) : activeMode === 'soft-scrub' ? (
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-status-success" />
          ) : (
            <ShieldOff className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">
                {t('settings.cliVault.shieldTitle', 'Agent file & secret protection')}
              </span>
              {activeMode === 'soft-scrub' ? (
                <SettingsBadge tone="accent">
                  {t('settings.secretsVault.softScrubActiveBadge', 'Soft + Scrub active')}
                </SettingsBadge>
              ) : activeMode === 'hard-os' ? (
                <SettingsBadge
                  tone="accent"
                  className="border-[#D9531E]/50 bg-[#D9531E]/15 text-[#D9531E]"
                >
                  {t('settings.secretsVault.hardOsActiveBadge', 'Hard OS active')}
                </SettingsBadge>
              ) : (
                <SettingsBadge tone="muted">
                  {t('settings.secretsVault.disabledModeBadge', 'Disabled')}
                </SettingsBadge>
              )}
              <SettingsBadge tone="muted">
                {shield === null
                  ? t('settings.cliVault.checking', 'Checking')
                  : shield.available
                    ? shield.backend
                    : t('settings.cliVault.unavailableBadge', 'OS sandbox unavailable')}
              </SettingsBadge>
              {activeMode !== 'disabled' && effectiveStatus.hooksInstalled ? (
                <SettingsBadge tone="muted">
                  {t('settings.secretsVault.hooksInstalledBadge', 'Hooks installed')}
                </SettingsBadge>
              ) : null}
              {activeMode === 'disabled' && effectiveStatus.rollbackSafe ? (
                <SettingsBadge tone="muted">
                  {t('settings.secretsVault.rollbackSafeBadge', 'User hooks preserved')}
                </SettingsBadge>
              ) : null}
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="size-6 text-muted-foreground hover:text-foreground"
                aria-label={t(
                  'settings.secretsVault.shieldInfoAria',
                  'Learn how hybrid file protection works'
                )}
                onClick={onOpenInfo}
              >
                <HelpCircle className="size-3.5" />
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(
                'settings.secretsVault.hybridShieldSummary',
                'Keep normal .env files in your repos while blocking AI agents from reading sensitive patterns. Choose Soft + Scrub (apps & tests keep working) or Surgical Hard OS.'
              )}
            </p>
          </div>
        </div>
      </div>

      <div className="space-y-2.5 border-t border-border/50 pt-2.5">
        <div
          role="radiogroup"
          aria-label={t('settings.secretsVault.shieldModeGroupAria', 'Agent shield protection mode')}
          className="grid grid-cols-1 gap-2 sm:grid-cols-3"
        >
          {SHIELD_MODE_OPTIONS.map((option) => {
            const isSelected = activeMode === option.mode
            const isHardUnavailable =
              option.mode === 'hard-os' && shield !== null && !shield.available
            return (
              <button
                key={option.mode}
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={saving}
                onClick={() => {
                  if (!isSelected && !saving) {
                    void onSelectMode(option.mode)
                  }
                }}
                className={cn(
                  'flex flex-col items-start gap-1.5 rounded-md border p-2.5 text-left transition-colors',
                  isSelected
                    ? 'border-[#D9531E]/80 bg-[#D9531E]/10'
                    : 'border-border/60 bg-background/60 hover:border-border hover:bg-card/80',
                  saving ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                )}
              >
                <div className="flex w-full items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        'flex size-3.5 shrink-0 items-center justify-center rounded-full border',
                        isSelected ? 'border-[#D9531E]' : 'border-muted-foreground/50'
                      )}
                    >
                      {isSelected ? (
                        <span className="size-2 rounded-full bg-[#D9531E]" />
                      ) : null}
                    </span>
                    <span className="text-xs font-medium text-foreground">
                      {t(option.titleKey, option.defaultTitle)}
                    </span>
                  </div>
                  {option.badgeKey && option.defaultBadge ? (
                    <SettingsBadge
                      tone={isSelected ? 'accent' : 'muted'}
                      className={
                        isSelected
                          ? 'border-[#D9531E]/40 bg-[#D9531E]/15 text-[#D9531E]'
                          : undefined
                      }
                    >
                      {t(option.badgeKey, option.defaultBadge)}
                    </SettingsBadge>
                  ) : null}
                </div>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  {t(option.descKey, option.defaultDesc)}
                </p>
                {isHardUnavailable ? (
                  <span className="text-3xs text-amber-400">
                    {t(
                      'settings.secretsVault.hardOsUnavailableHint',
                      'OS sandbox backend unavailable on this host'
                    )}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>

        {shield?.backend === 'bubblewrap' && (activeMode === 'hard-os' || shield.enabled) ? (
          <div className="flex items-start justify-between gap-3 rounded border border-border/40 bg-muted/20 px-2.5 py-2">
            <div className="min-w-0 space-y-0.5">
              <div className="text-2xs font-medium text-foreground">
                {t(
                  'settings.secretsVault.isolatePidTitle',
                  'Isolate PID namespace (--unshare-pid)'
                )}
              </div>
              <p className="text-2xs text-muted-foreground">
                {t(
                  'settings.secretsVault.isolatePidDesc',
                  'Optional. Hides host /proc from agents, but can break ps, lsof, and local service monitors.'
                )}
              </p>
            </div>
            <Switch
              checked={config.isolatePid}
              disabled={saving}
              onCheckedChange={(checked) => void onUpdateConfig({ isolatePid: checked })}
              aria-label={t(
                'settings.secretsVault.isolatePidAria',
                'Isolate PID namespace in Bubblewrap'
              )}
            />
          </div>
        ) : null}
      </div>

      <div className="border-t border-border/50 pt-2.5">
        <button
          type="button"
          className="flex w-full items-center justify-between text-left text-xs font-medium text-foreground hover:text-foreground/85"
          onClick={() => setRulesOpen((prev) => !prev)}
        >
          <span className="flex items-center gap-1.5">
            {rulesOpen ? (
              <ChevronDown className="size-3.5" />
            ) : (
              <ChevronRight className="size-3.5" />
            )}
            {t('settings.secretsVault.fileRulesHeading', 'File pattern rules')}
            <SettingsBadge tone="muted">{activeRuleCount}</SettingsBadge>
          </span>
          <span className="text-2xs font-normal text-muted-foreground">
            {t('settings.secretsVault.rulePrecedence', 'Allow > Hard > Soft + Scrub')}
          </span>
        </button>

        {rulesOpen ? (
          <div className="mt-2.5 space-y-2">
            <div className="space-y-1.5">
              {config.fileRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/50 bg-background/60 px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-xs text-foreground">{rule.pattern}</div>
                    {rule.description ? (
                      <div className="truncate text-2xs text-muted-foreground">
                        {rule.description}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Select
                      value={rule.mode}
                      disabled={controlsDisabled}
                      onValueChange={(value) =>
                        updateRule(rule.id, { mode: value as FileProtectionMode })
                      }
                    >
                      <SelectTrigger className="h-7 w-[118px] text-2xs">
                        <SelectValue>{MODE_LABELS[rule.mode]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="soft-scrub">Soft + Scrub</SelectItem>
                        <SelectItem value="hard">Hard (OS)</SelectItem>
                        <SelectItem value="allow">Allow</SelectItem>
                      </SelectContent>
                    </Select>
                    <Switch
                      checked={rule.enabled}
                      disabled={controlsDisabled}
                      onCheckedChange={(checked) => updateRule(rule.id, { enabled: checked })}
                      aria-label={`Toggle rule ${rule.pattern}`}
                    />
                    {!rule.builtIn ? (
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        disabled={controlsDisabled}
                        className="size-7 text-muted-foreground hover:text-destructive"
                        aria-label={`Delete rule ${rule.pattern}`}
                        onClick={() => removeRule(rule.id)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Input
                value={newPattern}
                onChange={(event) => setNewPattern(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    addRule()
                  }
                }}
                placeholder={t(
                  'settings.secretsVault.addRulePlaceholder',
                  'Add glob pattern (e.g. **/.env.staging, **/credentials*.json)'
                )}
                className="h-8 min-w-[200px] flex-1 font-mono text-xs"
                disabled={controlsDisabled}
              />
              <Select
                value={newMode}
                disabled={controlsDisabled}
                onValueChange={(value) => setNewMode(value as FileProtectionMode)}
              >
                <SelectTrigger className="h-8 w-[124px] text-xs">
                  <SelectValue>{MODE_LABELS[newMode]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="soft-scrub">Soft + Scrub</SelectItem>
                  <SelectItem value="hard">Hard (OS)</SelectItem>
                  <SelectItem value="allow">Allow</SelectItem>
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={controlsDisabled || !newPattern.trim()}
                onClick={addRule}
              >
                <Plus className="mr-1 size-3.5" />
                {t('settings.secretsVault.addRuleButton', 'Add')}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {existingHomeOptions.length > 0 ? (
        <div className="border-t border-border/50 pt-2.5">
          <button
            type="button"
            className="flex w-full items-center justify-between text-left text-xs font-medium text-foreground hover:text-foreground/85"
            onClick={() => setHomePathsOpen((prev) => !prev)}
          >
            <span className="flex items-center gap-1.5">
              {homePathsOpen ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
              <FolderLock className="size-3.5 text-muted-foreground" />
              {t('settings.secretsVault.homePathsHeading', '$HOME credential paths (Hard mode)')}
              <SettingsBadge tone="muted">
                {enabledHomeCount}/{existingHomeOptions.length}
              </SettingsBadge>
            </span>
            <span className="text-2xs font-normal text-muted-foreground">
              {t('settings.secretsVault.homePathsHint', 'Uncheck paths you want AI to keep using')}
            </span>
          </button>

          {homePathsOpen ? (
            <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {existingHomeOptions.map((opt) => (
                <div
                  key={opt.subpath}
                  className="flex items-center justify-between gap-2 rounded border border-border/50 bg-background/60 px-2.5 py-1.5"
                >
                  <span className="truncate font-mono text-xs text-foreground">
                    ~/{opt.subpath}
                  </span>
                  <Switch
                    checked={opt.enabled}
                    disabled={saving}
                    onCheckedChange={(checked) => toggleHomeSubpath(opt.subpath, checked)}
                    aria-label={`Hide ~/${opt.subpath} in Hard mode`}
                  />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
