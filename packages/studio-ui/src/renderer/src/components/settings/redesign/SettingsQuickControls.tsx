import { useEffect, useMemo, useState } from 'react'
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Circle,
  Lock,
  Monitor,
  Moon,
  ShieldCheck,
  Sun
} from 'lucide-react'
import type { GlobalAgentPolicy } from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { getAgentPolicyApi } from '../agent-policy/agent-policy-api'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { SettingsNavSection } from '../navigation/settings-navigation-types'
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
        compact ? 'py-2.5' : 'py-3.5'
      )}
    >
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block cursor-pointer text-sm font-medium text-foreground">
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
          'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E] focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none',
          checked
            ? 'border-[#D9531E] bg-[#D9531E]'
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
        compact ? 'py-2.5' : 'py-3.5'
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{label}</p>
        {description ? (
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div
        role="radiogroup"
        aria-label={label}
        className="inline-flex shrink-0 items-center rounded-lg border border-border bg-muted/40 p-0.5"
      >
        {options.map((opt) => {
          const active = opt.value === value
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChange(opt.value)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E] motion-reduce:transition-none',
                active
                  ? 'bg-background text-foreground shadow-xs'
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
  layout?: 'cards' | 'steps' | 'ledger'
  onOpenHubDetail: (hubId: SettingsHubId, sectionId: string) => void
}

export function SettingsQuickSetupPanel({
  context,
  layout = 'cards',
  onOpenHubDetail
}: QuickSetupProps): React.JSX.Element {
  const { model } = context
  const settings = model.settings
  const update = (patch: Partial<GlobalSettings>): void => {
    void model.updateSettings(patch)
  }

  const [agentPolicy, setAgentPolicy] = useState<GlobalAgentPolicy | null>(null)
  useEffect(() => {
    if (hubId !== 'security-privacy') return
    const api = getAgentPolicyApi()
    if (!api) return
    let active = true
    void api
      .getGlobal()
      .then((pol) => {
        if (active) setAgentPolicy(pol)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [hubId])

  const toggleAgentPolicy = (enabled: boolean): void => {
    const api = getAgentPolicyApi()
    if (!api || !agentPolicy) return
    const next = { ...agentPolicy, enabled }
    setAgentPolicy(next)
    void api
      .setGlobal(next)
      .then(setAgentPolicy)
      .catch(() => setAgentPolicy(agentPolicy))
  }

  const readinessItems = useMemo(() => {
    const hasDefaultAgent = settings.defaultTuiAgent !== 'blank'
    const hasThemeSet = Boolean(settings.theme)
    const hasGitFlow = settings.autoRenameBranchFromWork || settings.refreshLocalBaseRefOnWorktreeCreate
    const privacyConfigured = settings.telemetry?.optedIn !== undefined
    return [
      { id: 'agent', label: 'Default AI agent', done: hasDefaultAgent },
      { id: 'theme', label: 'Appearance theme', done: hasThemeSet },
      { id: 'git', label: 'Git workflow', done: hasGitFlow },
      { id: 'privacy', label: 'Privacy choice', done: privacyConfigured }
    ]
  }, [settings])

  const readyCount = readinessItems.filter((item) => item.done).length
  const progressPct = Math.round((readyCount / readinessItems.length) * 100)

  const currentAgentValue =
    settings.defaultTuiAgent === 'blank' ? null : (settings.defaultTuiAgent ?? null)

  return (
    <div className="space-y-5">
      {/* Compact Readiness Bar */}
      <div
        className={cn(
          'rounded-xl border border-border bg-card/60',
          layout === 'ledger' ? 'px-4 py-3' : 'p-4'
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">
              Workspace readiness
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {readyCount} of {readinessItems.length} core defaults configured. Every control below saves immediately.
            </p>
          </div>
          <span className="rounded-md bg-muted px-2 py-1 font-mono text-xs font-medium text-foreground">
            {progressPct}%
          </span>
        </div>
        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-[#D9531E] transition-[width] duration-200 motion-reduce:transition-none"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
          {readinessItems.map((item) => (
            <span
              key={item.id}
              className={cn(
                'inline-flex items-center gap-1.5 text-xs',
                item.done ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              {item.done ? (
                <CheckCircle2 className="size-3.5 text-[#D9531E]" />
              ) : (
                <Circle className="size-3.5 text-muted-foreground/60" />
              )}
              <span>{item.label}</span>
            </span>
          ))}
        </div>
      </div>

      {/* Essential Quick Setup Controls */}
      <div
        className={cn(
          layout === 'cards' && 'grid grid-cols-1 gap-4 lg:grid-cols-2',
          layout === 'steps' && 'space-y-4',
          layout === 'ledger' && 'divide-y divide-border rounded-xl border border-border bg-card/40'
        )}
      >
        {/* Block 1: AI Engine */}
        <section
          className={cn(
            layout === 'ledger'
              ? 'p-4'
              : 'rounded-xl border border-border bg-card/50 p-4'
          )}
        >
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/60">
            <div>
              <h4 className="text-sm font-semibold text-foreground">
                {layout === 'steps' ? '1. AI Engine & Chat' : 'AI Engine & Chat'}
              </h4>
              <p className="text-xs text-muted-foreground">
                Pick the agent launched in new chats and workspaces.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenHubDetail('ai-agents', 'agents')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              <span>All agent settings</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {PRIMARY_AGENT_CHOICES.map((choice) => {
              const selected = currentAgentValue === choice.id
              return (
                <button
                  key={choice.id ?? 'auto'}
                  type="button"
                  onClick={() => update({ defaultTuiAgent: choice.id })}
                  className={cn(
                    'flex flex-col items-start rounded-lg border px-3 py-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E] motion-reduce:transition-none',
                    selected
                      ? 'border-[#D9531E] bg-[#D9531E]/10 text-foreground'
                      : 'border-border bg-background/60 text-foreground hover:border-foreground/25 hover:bg-muted/40'
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-1 text-xs font-medium">
                    <span className="truncate">{choice.label}</span>
                    {selected ? <Check className="size-3.5 shrink-0 text-[#D9531E]" /> : null}
                  </span>
                  <span className="mt-0.5 truncate text-[11px] text-muted-foreground">
                    {choice.hint}
                  </span>
                </button>
              )
            })}
          </div>

          <div className="mt-2 divide-y divide-border/50">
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

        {/* Block 2: Appearance & Terminal */}
        <section
          className={cn(
            layout === 'ledger'
              ? 'p-4'
              : 'rounded-xl border border-border bg-card/50 p-4'
          )}
        >
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/60">
            <div>
              <h4 className="text-sm font-semibold text-foreground">
                {layout === 'steps' ? '2. Appearance & Terminal' : 'Appearance & Terminal'}
              </h4>
              <p className="text-xs text-muted-foreground">
                Theme, editor defaults, and terminal ergonomics.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenHubDetail('interface-chat', 'appearance')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              <span>Customize UI</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>

          <div className="mt-1 divide-y divide-border/50">
            <QuickSegmentRow
              label="Theme"
              description="Switch between dark charcoal, light, or OS preference."
              value={settings.theme}
              options={[
                { value: 'dark', label: 'Dark', icon: <Moon className="size-3" /> },
                { value: 'light', label: 'Light', icon: <Sun className="size-3" /> },
                { value: 'system', label: 'System', icon: <Monitor className="size-3" /> }
              ]}
              onChange={(theme) => update({ theme })}
              compact
            />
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

        {/* Block 3: Git & Workspaces */}
        <section
          className={cn(
            layout === 'ledger'
              ? 'p-4'
              : 'rounded-xl border border-border bg-card/50 p-4'
          )}
        >
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/60">
            <div>
              <h4 className="text-sm font-semibold text-foreground">
                {layout === 'steps' ? '3. Git & Workspaces' : 'Git & Workspaces'}
              </h4>
              <p className="text-xs text-muted-foreground">
                Worktree branch automation and base-ref behavior.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenHubDetail('workspace-dev', 'git')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              <span>Git details</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>

          <div className="mt-1 divide-y divide-border/50">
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

        {/* Block 4: Security & Privacy */}
        <section
          className={cn(
            layout === 'ledger'
              ? 'p-4'
              : 'rounded-xl border border-border bg-card/50 p-4'
          )}
        >
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/60">
            <div>
              <h4 className="text-sm font-semibold text-foreground">
                {layout === 'steps' ? '4. Security, Vault & Privacy' : 'Security, Vault & Privacy'}
              </h4>
              <p className="text-xs text-muted-foreground">
                Sealed credentials, API keys, and anonymous telemetry.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenHubDetail('security-privacy', 'api-keys')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              <span>Open Vault</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>

          <div className="mt-1 divide-y divide-border/50">
            <div className="flex items-center justify-between gap-3 py-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <ShieldCheck className="size-4 shrink-0 text-[#D9531E]" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">Agent Policy Gate</p>
                  <p className="text-xs text-muted-foreground">
                    Gate unsolicited Markdown writes, git push, hook bypasses, and protected paths.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenHubDetail('security-privacy', 'agent-policy')}
                className="shrink-0 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              >
                Configure
              </button>
            </div>
            <div className="flex items-center justify-between gap-3 py-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <Lock className="size-4 shrink-0 text-[#D9531E]" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">Sealed CLI Vault & API Keys</p>
                  <p className="text-xs text-muted-foreground">
                    Manage aws, gh, gcloud, sentry profiles and sealed project secrets.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenHubDetail('security-privacy', 'api-keys')}
                className="shrink-0 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              >
                Manage
              </button>
            </div>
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
          </div>
        </section>
      </div>
    </div>
  )
}

type HubQuickPanelProps = {
  hubId: SettingsHubId
  context: SettingsRenderContext
  sections: readonly SettingsNavSection[]
  compact?: boolean
  stacked?: boolean
  onOpenDetailSection: (sectionId: string) => void
}

export function SettingsHubQuickPanel({
  hubId,
  context,
  sections,
  compact = false,
  stacked = false,
  onOpenDetailSection
}: HubQuickPanelProps): React.JSX.Element {
  const { model } = context
  const settings = model.settings
  const update = (patch: Partial<GlobalSettings>): void => {
    void model.updateSettings(patch)
  }

  const [agentPolicy, setAgentPolicy] = useState<GlobalAgentPolicy | null>(null)
  useEffect(() => {
    if (hubId !== 'security-privacy') return
    const api = getAgentPolicyApi()
    if (!api) return
    let active = true
    void api
      .getGlobal()
      .then((pol) => {
        if (active) setAgentPolicy(pol)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [hubId])

  const toggleAgentPolicy = (enabled: boolean): void => {
    const api = getAgentPolicyApi()
    if (!api || !agentPolicy) return
    const next = { ...agentPolicy, enabled }
    setAgentPolicy(next)
    void api
      .setGlobal(next)
      .then(setAgentPolicy)
      .catch(() => setAgentPolicy(agentPolicy))
  }

  const renderControls = (): React.ReactNode => {
    switch (hubId) {
      case 'ai-agents':
        return (
          <>
            <QuickSegmentRow
              label="Default agent"
              description="Agent launched by default in new workspaces and chats."
              value={(settings.defaultTuiAgent === 'blank' ? 'auto' : settings.defaultTuiAgent ?? 'auto') as string}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: 'antigravity', label: 'Antigravity' },
                { value: 'copilot', label: 'Copilot' },
                { value: 'claude', label: 'Claude' }
              ]}
              onChange={(val) =>
                update({ defaultTuiAgent: val === 'auto' ? null : (val as TuiAgent) })
              }
              compact={compact}
              stacked={stacked}
            />
            <QuickToggleRow
              id="q-ai-resume"
              label="Resume working chats on restart"
              description="Keep structured agent sessions alive across app restarts."
              checked={settings.nativeChatResumeWorkOnRestart ?? true}
              onChange={(nativeChatResumeWorkOnRestart) => update({ nativeChatResumeWorkOnRestart })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-ai-visuals"
              label="Inline visuals in Native Chat"
              description="Allow agents to render interactive charts and diagrams inline."
              checked={settings.nativeChatInlineVisuals ?? true}
              onChange={(nativeChatInlineVisuals) => update({ nativeChatInlineVisuals })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-ai-memory-btn"
              label="Show AI Memory in sidebar"
              description="Pin quick access to persistent cross-session memory."
              checked={settings.showAiMemoryButton ?? true}
              onChange={(showAiMemoryButton) => update({ showAiMemoryButton })}
              compact={compact}
            />
          </>
        )

      case 'workspace-dev':
        return (
          <>
            <QuickSegmentRow
              label="Diff view mode"
              description="How file changes open in Source Control."
              value={settings.diffDefaultView}
              options={[
                { value: 'side-by-side', label: 'Side by side' },
                { value: 'inline', label: 'Inline' }
              ]}
              onChange={(diffDefaultView) => update({ diffDefaultView })}
              compact={compact}
              stacked={stacked}
            />
            <QuickToggleRow
              id="q-ws-branch"
              label="Auto-rename branch from work"
              description="Derive readable branch names from your first prompt."
              checked={settings.autoRenameBranchFromWork}
              onChange={(autoRenameBranchFromWork) => update({ autoRenameBranchFromWork })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-ws-history"
              label="Scope shell history per worktree"
              description="Prevent Up-arrow from mixing commands across unrelated tasks."
              checked={settings.terminalScopeHistoryByWorktree}
              onChange={(terminalScopeHistoryByWorktree) =>
                update({ terminalScopeHistoryByWorktree })
              }
              compact={compact}
            />
            <QuickToggleRow
              id="q-ws-autosave"
              label="Editor auto-save"
              description="Automatically write modified files to disk."
              checked={settings.editorAutoSave}
              onChange={(editorAutoSave) => update({ editorAutoSave })}
              compact={compact}
            />
          </>
        )

      case 'security-privacy': {
        const activeRulesCount = agentPolicy
          ? [...agentPolicy.builtinRules, ...agentPolicy.customRules].filter(
              (r) => r.enabled && r.action !== 'allow'
            ).length
          : null
        return (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[#D9531E]/35 bg-[#D9531E]/10 text-[#D9531E]">
                  <ShieldCheck className="size-4" />
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-foreground">Agent Policy Gate</p>
                    {agentPolicy ? (
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none',
                          agentPolicy.enabled
                            ? 'border-status-success/30 bg-status-success/10 text-status-success'
                            : 'border-border bg-muted/50 text-muted-foreground'
                        )}
                      >
                        {agentPolicy.enabled
                          ? `Active · ${activeRulesCount ?? 0} rules`
                          : 'Paused'}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Trust Pyramid guardrails, allowed Markdown & temp paths, live approval modals, and agent hooks.
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2.5">
                {agentPolicy ? (
                  <button
                    type="button"
                    role="switch"
                    aria-label="Enable Agent Policy Gate"
                    aria-checked={agentPolicy.enabled}
                    onClick={() => toggleAgentPolicy(!agentPolicy.enabled)}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E] focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none',
                      agentPolicy.enabled
                        ? 'border-[#D9531E] bg-[#D9531E]'
                        : 'border-border bg-muted'
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none block size-3.5 rounded-full bg-white shadow-sm transition-transform duration-150 motion-reduce:transition-none',
                        agentPolicy.enabled ? 'translate-x-[18px]' : 'translate-x-[2px]'
                      )}
                    />
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => onOpenDetailSection('agent-policy')}
                  className="shrink-0 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-[#D9531E]"
                >
                  Configure
                </button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 py-3">
              <div className="flex items-center gap-3 min-w-0">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
                  <Lock className="size-4" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    Secrets, CLI Vault & API Keys
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Sealed CLI credentials, environment secrets, and API key gateway.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenDetailSection('api-keys')}
                className="shrink-0 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              >
                Manage Vault
              </button>
            </div>
            <QuickToggleRow
              id="q-sec-telemetry"
              label="Anonymous telemetry"
              description="Share anonymized feature usage; code and credentials are never sent."
              checked={Boolean(settings.telemetry?.optedIn)}
              onChange={(optedIn) =>
                update({
                  telemetry: {
                    ...(settings.telemetry ?? { optedIn: false }),
                    optedIn
                  }
                })
              }
              compact={compact}
            />
            <QuickToggleRow
              id="q-sec-osc52"
              label="Allow terminal OSC 52 clipboard writes"
              description="Let TUI tools copy to clipboard; clipboard read queries remain blocked."
              checked={settings.terminalAllowOsc52Clipboard}
              onChange={(terminalAllowOsc52Clipboard) => update({ terminalAllowOsc52Clipboard })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-sec-coord-approve"
              label="Coordinator worker approvals"
              description="Allow coordinator agents to approve worker permission prompts locally."
              checked={settings.orchestrationCoordinatorApprovalsEnabled ?? false}
              onChange={(orchestrationCoordinatorApprovalsEnabled) =>
                update({ orchestrationCoordinatorApprovalsEnabled })
              }
              compact={compact}
            />
          </>
        )
      }

      case 'interface-chat':
        return (
          <>
            <QuickSegmentRow
              label="Appearance theme"
              description="Global color scheme for Harpia Studio."
              value={settings.theme}
              options={[
                { value: 'dark', label: 'Dark', icon: <Moon className="size-3" /> },
                { value: 'light', label: 'Light', icon: <Sun className="size-3" /> },
                { value: 'system', label: 'System', icon: <Monitor className="size-3" /> }
              ]}
              onChange={(theme) => update({ theme })}
              compact={compact}
              stacked={stacked}
            />
            <QuickToggleRow
              id="q-ui-queue"
              label="Queue chat follow-ups"
              description="Let you type and queue the next prompt while an agent is responding."
              checked={settings.nativeChatQueueFollowUps ?? true}
              onChange={(nativeChatQueueFollowUps) => update({ nativeChatQueueFollowUps })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-ui-spellcheck"
              label="Chat composer spellcheck"
              description="Underline typos and enable system text replacements in chat."
              checked={settings.nativeChatComposerSpellcheck ?? true}
              onChange={(nativeChatComposerSpellcheck) => update({ nativeChatComposerSpellcheck })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-ui-titlebar"
              label="Show app name in titlebar"
              description="Display the Harpia Studio label in the top window bar."
              checked={settings.showTitlebarAppName}
              onChange={(showTitlebarAppName) => update({ showTitlebarAppName })}
              compact={compact}
            />
          </>
        )

      case 'automation-sharing':
        return (
          <>
            <QuickToggleRow
              id="q-auto-sidebar"
              label="Show Automations in sidebar"
              description="Keep scheduled agent runs pinned in the left navigation."
              checked={settings.showAutomationsButton ?? true}
              onChange={(showAutomationsButton) => update({ showAutomationsButton })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-auto-tasks"
              label="Show Tasks in sidebar"
              description="Quick access to Linear, GitHub Issues, and Jira work items."
              checked={settings.showTasksButton}
              onChange={(showTasksButton) => update({ showTasksButton })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-auto-artifacts"
              label="Allow public artifact sharing"
              description="Enable unlisted links for HTML and Markdown artifacts."
              checked={settings.artifactSharingEnabled ?? true}
              onChange={(artifactSharingEnabled) => update({ artifactSharingEnabled })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-auto-skills"
              label="Show Skills in sidebar"
              description="Browse and manage installed agent skills from the sidebar."
              checked={settings.showSkillsButton ?? true}
              onChange={(showSkillsButton) => update({ showSkillsButton })}
              compact={compact}
            />
          </>
        )

      case 'remote-mobile':
        return (
          <>
            <QuickToggleRow
              id="q-rem-mobile-btn"
              label="Show Mobile companion in sidebar"
              description="Quick access to pairing QR code and mobile remote control."
              checked={settings.showMobileButton ?? false}
              onChange={(showMobileButton) => update({ showMobileButton })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-rem-ssh-browser"
              label="Route SSH workspace browser traffic"
              description="Open localhost URLs inside SSH workspaces through the remote host."
              checked={settings.browserSshWorkspaceRoutingEnabled ?? false}
              onChange={(browserSshWorkspaceRoutingEnabled) =>
                update({ browserSshWorkspaceRoutingEnabled })
              }
              compact={compact}
            />
            <QuickToggleRow
              id="q-rem-inapp-links"
              label="Open links in embedded browser"
              description="Launch workspace links in Harpia instead of your system browser."
              checked={settings.openLinksInApp}
              onChange={(openLinksInApp) => update({ openLinksInApp })}
              compact={compact}
            />
          </>
        )

      case 'system-labs':
      default:
        return (
          <>
            <QuickSegmentRow
              label="Terminal GPU acceleration"
              description="Use WebGL when supported for high-throughput terminal output."
              value={settings.terminalGpuAcceleration}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: 'on', label: 'On' },
                { value: 'off', label: 'Off' }
              ]}
              onChange={(terminalGpuAcceleration) => update({ terminalGpuAcceleration })}
              compact={compact}
              stacked={stacked}
            />
            <QuickToggleRow
              id="q-sys-floating"
              label="Floating workspace"
              description="Keep a global terminal and markdown scratchpad outside repos."
              checked={settings.floatingTerminalEnabled}
              onChange={(floatingTerminalEnabled) => update({ floatingTerminalEnabled })}
              compact={compact}
            />
            <QuickToggleRow
              id="q-sys-http1"
              label="HTTP/1.1 compatibility mode"
              description="Work around corporate TLS proxies that break HTTP/2 streams."
              checked={settings.electronHttp1CompatibilityMode ?? false}
              onChange={(electronHttp1CompatibilityMode) =>
                update({ electronHttp1CompatibilityMode })
              }
              compact={compact}
            />
          </>
        )
    }
  }

  return (
    <div className="space-y-5">
      <div className="divide-y divide-border/60 rounded-xl border border-border bg-card/50 px-4">
        {renderControls()}
      </div>

      {/* Direct jump tiles to consolidated Detail modules */}
      {sections.length > 0 ? (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              Detailed modules in this group ({sections.length})
            </h3>
          </div>
          <div
            className={cn(
              'grid grid-cols-1 gap-2',
              sections.length > 1 && !stacked && 'sm:grid-cols-2'
            )}
          >
            {sections.map((section) => {
              const Icon = section.icon
              return (
                <button
                  key={section.id}
                  type="button"
                  onClick={() => onOpenDetailSection(section.id)}
                  className="group flex items-start gap-3 rounded-lg border border-border/80 bg-card/40 p-3 text-left outline-none transition-colors duration-150 hover:border-foreground/25 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-[#D9531E] motion-reduce:transition-none"
                >
                  <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-colors duration-150 group-hover:text-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {section.title}
                      </span>
                      <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground/70 transition-colors duration-150 group-hover:text-foreground" />
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {section.description}
                    </p>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
