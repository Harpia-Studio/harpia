import { ArrowUpRight, Check, Monitor, Moon, ShieldCheck, Sliders, Sun } from 'lucide-react'
import { cn } from '@/lib/class-names'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import {
  BUILTIN_DARK_PRESETS,
  BUILTIN_LIGHT_PRESETS,
  applyHarpiaPresetToDocument,
  resolveActiveHarpiaPreset,
  type HarpiaBaseMode,
  type HarpiaThemePreset
} from '@/app-shell/appearance/harpia-theme-presets'
import { useHarpiaThemePreferences } from '../appearance/themes/HarpiaThemeStudio'
import { UIZoomControl } from '../appearance/UIZoomControl'
import type { SettingsRenderContext } from '../page/settings-render-context'
import type { SettingsHubId } from './settings-hubs'

const PRIMARY_AGENT_CHOICES: readonly { id: TuiAgent | null; label: string; hint: string }[] = [
  { id: null, label: 'Auto-detect', hint: 'First installed agent' },
  { id: 'antigravity', label: 'Antigravity', hint: 'Gemini / agy CLI' },
  { id: 'copilot', label: 'GitHub Copilot', hint: 'copilot CLI' },
  { id: 'claude', label: 'Claude Code', hint: 'claude CLI' },
  { id: 'codex', label: 'Codex', hint: 'codex CLI' },
  { id: 'gemini', label: 'Gemini CLI', hint: 'gemini CLI' }
]

type QuickToggleRowProps = {
  id: string
  label: string
  description: string
  checked: boolean
  onChange: (checked: boolean) => void
  compact?: boolean
}

export function QuickToggleRow({
  id,
  label,
  description,
  checked,
  onChange,
  compact = false
}: QuickToggleRowProps): React.JSX.Element {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-4',
        compact ? 'py-3' : 'py-3.5'
      )}
    >
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block cursor-pointer text-[13.5px] font-medium text-foreground">
          {label}
        </label>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-harpia-rust focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none',
          checked
            ? 'border-harpia-rust bg-harpia-rust'
            : 'border-border bg-muted'
        )}
      >
        <span
          className={cn(
            'pointer-events-none block size-3.5 rounded-full bg-white shadow-sm transition-transform duration-150 motion-reduce:transition-none',
            checked ? 'translate-x-[18px]' : 'translate-x-[2px]'
          )}
        />
      </button>
    </div>
  )
}

type QuickSegmentProps<T extends string> = {
  label: string
  description?: string
  value: T
  options: readonly { value: T; label: string; icon?: React.ReactNode }[]
  onChange: (value: T) => void
  compact?: boolean
  stacked?: boolean
}

export function QuickSegmentRow<T extends string>({
  label,
  description,
  value,
  options,
  onChange,
  compact = false,
  stacked = false
}: QuickSegmentProps<T>): React.JSX.Element {
  return (
    <div
      className={cn(
        stacked
          ? 'flex flex-col items-start gap-2.5'
          : 'flex flex-wrap items-center justify-between gap-3',
        compact ? 'py-3' : 'py-3.5'
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] font-medium text-foreground">{label}</p>
        {description ? (
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div
        role="radiogroup"
        aria-label={label}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
          e.preventDefault()
          const currentIndex = Math.max(0, options.findIndex((opt) => opt.value === value))
          const delta = e.key === 'ArrowRight' ? 1 : -1
          const nextIndex = (currentIndex + delta + options.length) % options.length
          onChange(options[nextIndex].value)
          const radios = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')
          radios[nextIndex]?.focus()
        }}
        className="inline-flex max-w-full flex-wrap items-center rounded-lg border border-border bg-muted/60 p-0.5"
      >
        {options.map((opt, index) => {
          const active = opt.value === value
          const hasMatch = options.some((item) => item.value === value)
          const tabIndex = active || (!hasMatch && index === 0) ? 0 : -1
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              tabIndex={tabIndex}
              aria-checked={active}
              onClick={() => onChange(opt.value)}
              className={cn(
                'inline-flex min-h-7 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                active
                  ? 'bg-harpia-rust-soft text-foreground ring-1 ring-harpia-rust-ring'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {opt.icon}
              <span>{opt.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

type QuickSetupProps = {
  context: SettingsRenderContext
  onOpenHubDetail: (hubId: SettingsHubId, sectionId: string) => void
}

export function SettingsQuickSetupPanel({
  context,
  onOpenHubDetail
}: QuickSetupProps): React.JSX.Element {
  const { model } = context
  const settings = model.settings
  const [themePrefs, updateThemePrefs] = useHarpiaThemePreferences()
  const update = (patch: Partial<GlobalSettings>): void => {
    void model.updateSettings(patch)
  }

  const resolvedMode: HarpiaBaseMode = themePrefs.customModeActive
    ? themePrefs.customDraft.mode
    : settings.theme === 'light'
      ? 'light'
      : settings.theme === 'dark'
        ? 'dark'
        : typeof window !== 'undefined' &&
            window.matchMedia?.('(prefers-color-scheme: light)').matches
          ? 'light'
          : 'dark'

  const activePreset = resolveActiveHarpiaPreset(themePrefs, resolvedMode)
  const quickVariations: readonly HarpiaThemePreset[] =
    resolvedMode === 'dark' ? BUILTIN_DARK_PRESETS : BUILTIN_LIGHT_PRESETS

  const handleQuickThemeMode = (mode: 'dark' | 'light' | 'system' | 'custom'): void => {
    if (mode === 'custom') {
      updateThemePrefs((prev) => {
        const next = { ...prev, customModeActive: true }
        applyHarpiaPresetToDocument(next.customDraft, { syncDocumentMode: true })
        return next
      })
      return
    }
    updateThemePrefs((prev) => {
      const next = { ...prev, customModeActive: false }
      const nextBase: HarpiaBaseMode =
        mode === 'light'
          ? 'light'
          : mode === 'dark'
            ? 'dark'
            : typeof window !== 'undefined' &&
                window.matchMedia?.('(prefers-color-scheme: light)').matches
              ? 'light'
              : 'dark'
      applyHarpiaPresetToDocument(resolveActiveHarpiaPreset(next, nextBase), {
        syncDocumentMode: false
      })
      return next
    })
    update({ theme: mode })
  }

  const handleQuickVariation = (preset: HarpiaThemePreset): void => {
    updateThemePrefs((prev) => {
      const next = {
        ...prev,
        customModeActive: false,
        darkPresetId: preset.mode === 'dark' ? preset.id : prev.darkPresetId,
        lightPresetId: preset.mode === 'light' ? preset.id : prev.lightPresetId
      }
      applyHarpiaPresetToDocument(preset, { syncDocumentMode: true })
      return next
    })
    if (settings.theme !== preset.mode && settings.theme !== 'system') {
      update({ theme: preset.mode })
    } else if (settings.theme === 'system') {
      const sysLight =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-color-scheme: light)').matches
      const sysMode: HarpiaBaseMode = sysLight ? 'light' : 'dark'
      if (preset.mode !== sysMode) {
        update({ theme: preset.mode })
      }
    }
  }

  const currentAgentValue =
    settings.defaultTuiAgent === 'blank' ? null : (settings.defaultTuiAgent ?? null)

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* Block 1: Appearance & Interface Scale */}
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">Appearance &amp; Scale</h2>
            <p className="text-xs text-muted-foreground">
              Theme, interface scale, and editor defaults.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenHubDetail('interface-chat', 'appearance')}
            className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-harpia-rust-ink outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
          >
            <span>Customize UI</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </button>
        </div>

        <div className="mt-1 divide-y divide-border">
          <div className="space-y-2.5 py-3">
            <QuickSegmentRow
              label="Theme"
              description="Dark & light variations, system sync, or Custom HEX palette."
              value={themePrefs.customModeActive ? 'custom' : settings.theme}
              options={[
                { value: 'dark', label: 'Dark', icon: <Moon aria-hidden="true" className="size-3.5" /> },
                { value: 'light', label: 'Light', icon: <Sun aria-hidden="true" className="size-3.5" /> },
                { value: 'system', label: 'System', icon: <Monitor aria-hidden="true" className="size-3.5" /> },
                { value: 'custom', label: 'Custom', icon: <Sliders aria-hidden="true" className="size-3.5" /> }
              ]}
              onChange={handleQuickThemeMode}
              compact
              stacked
            />
            {themePrefs.customModeActive ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/70 px-3 py-2">
                <span className="truncate text-xs text-muted-foreground">
                  Active custom theme:{' '}
                  <strong className="font-semibold text-foreground">
                    {themePrefs.customDraft.name}
                  </strong>
                </span>
                <button
                  type="button"
                  onClick={() => onOpenHubDetail('interface-chat', 'appearance')}
                  className="inline-flex min-h-7 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-harpia-rust-ink outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
                >
                  <span>Edit HEX palette</span>
                  <ArrowUpRight aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {quickVariations.map((preset) => {
                  const selected = activePreset.id === preset.id
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => handleQuickVariation(preset)}
                      className={cn(
                        'inline-flex min-h-7 items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                        selected
                          ? 'border-harpia-rust-ring bg-harpia-rust-soft text-foreground'
                          : 'border-border bg-background/70 text-muted-foreground hover:border-input hover:bg-muted hover:text-foreground'
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className="size-2.5 rounded-full outline outline-1 -outline-offset-1 outline-black/15 dark:outline-white/15"
                        style={{ backgroundColor: preset.colors.background }}
                      />
                      <span>{preset.name}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
          <div className="flex flex-col items-start gap-2.5 py-3">
            <div className="min-w-0">
              <p className="text-[13.5px] font-medium text-foreground">Interface scale</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                Scale the entire Harpia workspace cleanly across monitors.
              </p>
            </div>
            <UIZoomControl />
          </div>
          <QuickSegmentRow
            label="Diff layout"
            description="Default view in Source Control and code reviews."
            value={settings.diffDefaultView}
            options={[
              { value: 'side-by-side', label: 'Side by side' },
              { value: 'inline', label: 'Inline' }
            ]}
            onChange={(diffDefaultView) => update({ diffDefaultView })}
            compact
          />
          <QuickToggleRow
            id="qs-autosave"
            label="Auto-save edited files"
            description="Persist editor changes automatically after a short pause."
            checked={settings.editorAutoSave}
            onChange={(editorAutoSave) => update({ editorAutoSave })}
            compact
          />
        </div>
      </section>

      {/* Block 2: AI Engine & Chat */}
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">AI Engine &amp; Chat</h2>
            <p className="text-xs text-muted-foreground">
              Pick the default coding agent launched in new workspaces.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenHubDetail('ai-agents', 'agents')}
            className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-harpia-rust-ink outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
          >
            <span>All agent settings</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </button>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {PRIMARY_AGENT_CHOICES.map((choice) => {
            const selected = currentAgentValue === choice.id
            return (
              <button
                key={choice.id ?? 'auto'}
                type="button"
                aria-pressed={selected}
                onClick={() => update({ defaultTuiAgent: choice.id })}
                className={cn(
                  'flex min-h-12 flex-col items-start justify-center rounded-lg border px-3 py-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                  selected
                    ? 'border-harpia-rust-ring bg-harpia-rust-soft text-foreground'
                    : 'border-border bg-background/70 text-foreground hover:border-input hover:bg-muted/60'
                )}
              >
                <span className="flex w-full items-center justify-between gap-1 text-xs font-semibold">
                  <span className="truncate">{choice.label}</span>
                  {selected ? <Check aria-hidden="true" className="size-3.5 shrink-0 text-harpia-rust-ink" /> : null}
                </span>
                <span className="mt-0.5 truncate text-[11px] text-muted-foreground">
                  {choice.hint}
                </span>
              </button>
            )
          })}
        </div>

        <div className="mt-2 divide-y divide-border">
          <QuickToggleRow
            id="qs-resume-chat"
            label="Resume active chats after restart"
            description="Restore in-progress native chats when reopening Harpia."
            checked={settings.nativeChatResumeWorkOnRestart ?? true}
            onChange={(checked) => update({ nativeChatResumeWorkOnRestart: checked })}
            compact
          />
          <QuickToggleRow
            id="qs-queue-followups"
            label="Queue follow-up messages"
            description="Send follow-ups while the agent is still working."
            checked={settings.nativeChatQueueFollowUps ?? true}
            onChange={(checked) => update({ nativeChatQueueFollowUps: checked })}
            compact
          />
        </div>
      </section>

      {/* Block 3: Git & Workspaces */}
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">Git &amp; Workspaces</h2>
            <p className="text-xs text-muted-foreground">
              Worktree branch automation and base-ref behavior.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenHubDetail('workspace-dev', 'git')}
            className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-harpia-rust-ink outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
          >
            <span>Git details</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </button>
        </div>

        <div className="mt-1 divide-y divide-border">
          <QuickToggleRow
            id="qs-auto-rename-branch"
            label="Auto-name branches from first prompt"
            description="Rename generated worktree branches based on the task."
            checked={settings.autoRenameBranchFromWork}
            onChange={(autoRenameBranchFromWork) => update({ autoRenameBranchFromWork })}
            compact
          />
          <QuickToggleRow
            id="qs-refresh-base-ref"
            label="Refresh base branch on create"
            description="Fast-forward local base ref before creating new worktrees."
            checked={settings.refreshLocalBaseRefOnWorktreeCreate}
            onChange={(refreshLocalBaseRefOnWorktreeCreate) =>
              update({ refreshLocalBaseRefOnWorktreeCreate })
            }
            compact
          />
          <QuickToggleRow
            id="qs-scope-history"
            label="Isolate shell history per worktree"
            description="Keep Up-arrow shell history scoped to each workspace."
            checked={settings.terminalScopeHistoryByWorktree}
            onChange={(terminalScopeHistoryByWorktree) =>
              update({ terminalScopeHistoryByWorktree })
            }
            compact
          />
        </div>
      </section>

      {/* Block 4: Security, Vault & Privacy */}
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">Security, Vault &amp; Privacy</h2>
            <p className="text-xs text-muted-foreground">
              Sealed credentials, API keys, and anonymous telemetry.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenHubDetail('security-privacy', 'api-keys')}
            className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-harpia-rust-ink outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
          >
            <span>Open Vault</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </button>
        </div>

        <div className="mt-1 divide-y divide-border">
          <QuickToggleRow
            id="qs-telemetry"
            label="Anonymous usage telemetry"
            description="Help improve Harpia without sending code, paths, or secrets."
            checked={Boolean(settings.telemetry?.optedIn)}
            onChange={(optedIn) =>
              update({
                telemetry: {
                  ...(settings.telemetry ?? { optedIn: false }),
                  optedIn
                }
              })
            }
            compact
          />
          <div className="flex items-center justify-between gap-3 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <ShieldCheck aria-hidden="true" className="size-4 shrink-0 text-harpia-rust-ink" />
              <div className="min-w-0">
                <p className="text-[13.5px] font-medium text-foreground">
                  Sealed CLI Vault &amp; API Keys
                </p>
                <p className="text-xs text-muted-foreground">
                  Manage aws, gh, gcloud, sentry profiles and OS sandbox rules.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onOpenHubDetail('security-privacy', 'api-keys')}
              className="min-h-8 shrink-0 rounded-lg border border-input bg-background px-3 py-1.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
            >
              Configure
            </button>
          </div>
        </div>
      </section>
    </div>
  )
}
