import { useCallback, useEffect, useState } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  Brain,
  Check,
  Copy,
  GitBranch,
  KeyRound,
  Keyboard,
  MessageSquare,
  Palette,
  ShieldCheck,
  Terminal
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useOptionalShortcutLabel } from '@/lib/keyboard/useShortcutLabel'
import { openCommandPalette } from '@/lib/app-commands/global-shortcut-actions'
import { Skeleton } from '@/components/ui/skeleton'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import { normalizeAgentDefaultSurface } from '../../../../../shared/native-chat/settings/native-chat-providers'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'
import type { SettingsRenderContext } from '../page/settings-render-context'
import type { SettingsHubId } from './settings-hubs'
import {
  QuickCapabilitiesCard,
  QuickGlobalRulesCard,
  QuickMcpPluginsCard
} from './QuickSetupInlineCards'

const MCP_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      harpia: {
        command: 'harpia',
        args: ['mcp', 'serve']
      }
    }
  },
  null,
  2
)

const PRIMARY_AGENT_CHOICES: readonly { id: TuiAgent | null; label: string; cli: string }[] = [
  { id: null, label: 'Auto-detect', cli: 'first found' },
  { id: 'antigravity', label: 'Antigravity', cli: 'agy' },
  { id: 'claude', label: 'Claude Code', cli: 'claude' },
  { id: 'codex', label: 'Codex', cli: 'codex' },
  { id: 'gemini', label: 'Gemini CLI', cli: 'gemini' },
  { id: 'copilot', label: 'Copilot', cli: 'copilot' }
]

const SECONDARY_SHORTCUTS: readonly {
  id: string
  title: string
  cue: string
  icon: typeof Brain
  target: { kind: 'hub'; hubId: SettingsHubId } | { kind: 'detail'; hubId: SettingsHubId; sectionId: string }
}[] = [
  {
    id: 'agent-policy',
    title: 'Agent Policy Gate',
    cue: 'Trust Pyramid & guardrails',
    icon: ShieldCheck,
    target: { kind: 'hub', hubId: 'agent-policy' }
  },
  {
    id: 'secrets-vault',
    title: 'Secrets & Vault',
    cue: 'Keys & shield',
    icon: KeyRound,
    target: { kind: 'hub', hubId: 'secrets-vault' }
  },
  {
    id: 'ai-memory',
    title: 'AI Memory',
    cue: 'Project context',
    icon: Brain,
    target: { kind: 'hub', hubId: 'ai-memory' }
  },
  {
    id: 'appearance',
    title: 'Theme & Scale',
    cue: 'Colors & zoom',
    icon: Palette,
    target: { kind: 'detail', hubId: 'interface-chat', sectionId: 'appearance' }
  }
]

type InstalledAgentSummary = {
  id: string
  name: string
  installed: boolean
}

type QuickToggleRowProps = {
  id: string
  label: string
  hint?: string
  checked: boolean
  onChange: (checked: boolean) => void
}

export function QuickToggleRow({
  id,
  label,
  hint,
  checked,
  onChange
}: QuickToggleRowProps): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div className="min-w-0 flex-1">
        <label
          htmlFor={id}
          className="block cursor-pointer text-[13px] font-medium text-foreground"
        >
          {label}
        </label>
        {hint ? <p className="text-[11px] text-muted-foreground">{hint}</p> : null}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none',
          checked
            ? 'border-[var(--harpia-rust)] bg-[var(--harpia-rust)]'
            : 'border-border bg-muted'
        )}
      >
        <span
          className={cn(
            'pointer-events-none block size-3.5 rounded-full bg-white shadow-sm motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
            checked ? 'translate-x-[18px]' : 'translate-x-[2px]'
          )}
        />
      </button>
    </div>
  )
}

type SettingsQuickSetupPanelProps = {
  context: SettingsRenderContext
  onOpenHub: (hubId: SettingsHubId) => void
  onOpenHubDetail: (hubId: SettingsHubId, sectionId: string) => void
}

// Module-level stale-while-revalidate cache keyed by transport so revisiting Quick Setup paints immediately without skeleton flash.
const quickSetupAgentsCache = new WeakMap<object, InstalledAgentSummary[]>()

export function SettingsQuickSetupPanel({
  context,
  onOpenHub,
  onOpenHubDetail
}: SettingsQuickSetupPanelProps): React.JSX.Element {
  const { settings, updateSettings } = context.model
  const transport = useHarpiaTransport()
  const cachedAgents = transport ? (quickSetupAgentsCache.get(transport) ?? null) : null
  const [copiedMcp, setCopiedMcp] = useState(false)
  const [installedAgents, setInstalledAgents] = useState<InstalledAgentSummary[]>(
    () => cachedAgents ?? []
  )
  const [agentsLoaded, setAgentsLoaded] = useState(() => cachedAgents !== null)

  const defaultSurface = normalizeAgentDefaultSurface(settings.agentDefaultSurface)

  useEffect(() => {
    if (!transport) return
    let cancelled = false
    Promise.all([
      transport
        .call<
          | { agents?: Array<{ id?: string; name?: string }> }
          | Array<{ id?: string; name?: string }>
        >('agent.catalog', {})
        .catch(() => []),
      transport
        .call<
          | {
              agents?: Array<{
                id?: string
                name?: string
                installed?: boolean
                definition?: { id?: string; name?: string }
              }>
            }
          | Array<{
              id?: string
              name?: string
              installed?: boolean
              definition?: { id?: string; name?: string }
            }>
        >('agent.installed', {})
        .catch(() => [])
    ])
      .then(([catalogRes, installedRes]) => {
        if (cancelled) return
        const catalogList = Array.isArray(catalogRes) ? catalogRes : (catalogRes?.agents ?? [])
        const installedList = Array.isArray(installedRes)
          ? installedRes
          : (installedRes?.agents ?? [])
        const installedById = new Map<string, { name?: string; installed: boolean }>()
        for (const entry of installedList) {
          const id = entry?.definition?.id ?? entry?.id
          if (typeof id !== 'string' || !id) continue
          installedById.set(id, {
            name: entry?.definition?.name ?? entry?.name,
            installed: entry?.installed === true
          })
        }
        const merged: InstalledAgentSummary[] = []
        const seen = new Set<string>()
        for (const entry of catalogList) {
          if (typeof entry?.id !== 'string' || !entry.id) continue
          seen.add(entry.id)
          const det = installedById.get(entry.id)
          merged.push({
            id: entry.id,
            name: entry.name || det?.name || entry.id,
            installed: det?.installed === true
          })
        }
        for (const [id, det] of installedById.entries()) {
          if (seen.has(id)) continue
          merged.push({
            id,
            name: det.name || id,
            installed: det.installed
          })
        }
        const items = merged.slice(0, 8)
        quickSetupAgentsCache.set(transport, items)
        setInstalledAgents(items)
      })
      .finally(() => {
        if (!cancelled) setAgentsLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [transport])

  const patch = (updates: Partial<GlobalSettings>) => {
    void updateSettings(updates)
  }

  const handleCopyMcp = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(MCP_SNIPPET)
      setCopiedMcp(true)
      window.setTimeout(() => setCopiedMcp(false), 1600)
    } catch {
      // Clipboard unavailable in non-secure context.
    }
  }, [])

  return (
    <div className="space-y-4">
      {/* 1. AI can configure Harpia via MCP or CLI */}
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-foreground">
                <Bot className="size-3.5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                Your AI
              </span>
              <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] px-2 py-1 font-mono text-[11px] text-[var(--harpia-rust-ink)]">
                <Terminal className="size-3" aria-hidden="true" />
                MCP / CLI
              </span>
              <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span className="inline-flex items-center rounded-md border border-border bg-background px-2 py-1 text-foreground">
                Harpia
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Your agent can configure Harpia for you. Protected changes still ask for your click.
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopyMcp()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              {copiedMcp ? (
                <Check className="size-3.5" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
              <span>{copiedMcp ? 'Copied' : 'Copy MCP'}</span>
            </button>
            <button
              type="button"
              onClick={() => onOpenHub('harpia-cli')}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              <span>Harpia CLI</span>
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      {/* 2. Agents: Open as + Default agent + Installed agents */}
      <section className="space-y-4 rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Bot className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">Agents</h2>
          </div>

          {/* Open agents as */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Open as</span>
            <div
              role="radiogroup"
              aria-label="Open agents as"
              className="inline-flex items-center rounded-lg border border-border bg-background p-0.5"
            >
              {(
                [
                  { id: 'chat', label: 'Chat', icon: MessageSquare },
                  { id: 'terminal', label: 'Terminal', icon: Terminal }
                ] as const
              ).map((opt) => {
                const Icon = opt.icon
                const active = defaultSurface === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => patch({ agentDefaultSurface: opt.id })}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
                      active
                        ? 'bg-[var(--harpia-rust-soft)] text-foreground ring-1 ring-[var(--harpia-rust-ring)]'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <Icon className="size-3" aria-hidden="true" />
                    <span>{opt.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        {/* Default Agent */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-muted-foreground">Default agent</span>
            <button
              type="button"
              onClick={() => onOpenHubDetail('ai-agents', 'agents')}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-[var(--harpia-rust-ink)] outline-none motion-safe:transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              Manage agents
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </button>
          </div>
          <div
            role="radiogroup"
            aria-label="Default AI coding agent"
            className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6"
          >
            {PRIMARY_AGENT_CHOICES.map((agent) => {
              const selected = (settings.defaultTuiAgent ?? null) === agent.id
              return (
                <button
                  key={agent.label}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => patch({ defaultTuiAgent: agent.id })}
                  className={cn(
                    'flex flex-col items-start rounded-lg border px-3 py-2 text-left outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] motion-reduce:transition-none',
                    selected
                      ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-foreground'
                      : 'border-border bg-background/60 text-foreground/85 hover:bg-muted'
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-1 text-xs font-medium">
                    <span className="truncate">{agent.label}</span>
                    {selected ? (
                      <Check
                        className="size-3 shrink-0 text-[var(--harpia-rust-ink)]"
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                  <span className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                    {agent.cli}
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Installed Agents status strip */}
        {!agentsLoaded ? (
          <div
            role="status"
            aria-label="Detecting installed agents"
            className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-3"
          >
            <span className="mr-1 text-xs font-medium text-muted-foreground">Installed</span>
            <Skeleton className="h-5 w-20 rounded-md" />
            <Skeleton className="h-5 w-16 rounded-md" />
            <Skeleton className="h-5 w-24 rounded-md" />
          </div>
        ) : installedAgents.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-3">
            <span className="mr-1 text-xs font-medium text-muted-foreground">Installed</span>
            {installedAgents.map((agent) => (
              <span
                key={agent.id}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium',
                  agent.installed
                    ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-foreground'
                    : 'border-border bg-background/50 text-muted-foreground'
                )}
              >
                {agent.installed ? (
                  <Check className="size-3 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                ) : null}
                <span>{agent.name}</span>
              </span>
            ))}
          </div>
        ) : null}

        <div className="grid gap-x-6 divide-y divide-border/60 border-t border-border/60 sm:grid-cols-2 sm:divide-y-0">
          <QuickToggleRow
            id="qs-resume-native-chat"
            label="Resume chats on restart"
            checked={settings.nativeChatResumeOnRestart !== false}
            onChange={(checked) => patch({ nativeChatResumeOnRestart: checked })}
          />
          <QuickToggleRow
            id="qs-queue-follow-ups"
            label="Queue follow-up messages"
            checked={settings.nativeChatQueueFollowUps !== false}
            onChange={(checked) => patch({ nativeChatQueueFollowUps: checked })}
          />
        </div>
      </section>

      {/* 3. Inline Quick Setup: Agent Skills, MCP & Plugins, Global Rules */}
      <QuickCapabilitiesCard />
      <QuickMcpPluginsCard onOpenHub={onOpenHub} />
      <QuickGlobalRulesCard onOpenHubDetail={onOpenHubDetail} />

      {/* 4. Secondary shortcuts (dedicated full pages) */}
      <section className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {SECONDARY_SHORTCUTS.map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.id}
              type="button"
              onClick={() =>
                item.target.kind === 'hub'
                  ? onOpenHub(item.target.hubId)
                  : onOpenHubDetail(item.target.hubId, item.target.sectionId)
              }
              className="group flex items-center justify-between gap-2.5 rounded-xl border border-border bg-card p-3.5 text-left outline-none motion-safe:transition-colors hover:border-[var(--harpia-rust-ring)] hover:bg-card/80 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-[var(--harpia-rust-ink)]">
                  <Icon className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-foreground">{item.title}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{item.cue}</div>
                </div>
              </div>
              <ArrowUpRight
                className="size-3.5 shrink-0 text-muted-foreground motion-safe:transition-colors group-hover:text-[var(--harpia-rust-ink)]"
                aria-hidden="true"
              />
            </button>
          )
        })}
      </section>

      {/* 4. Git & Worktrees */}
      <section className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between gap-2 pb-1">
          <div className="flex items-center gap-2">
            <GitBranch className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">Git &amp; Worktrees</h2>
          </div>
          <button
            type="button"
            onClick={() => onOpenHubDetail('workspace-dev', 'git')}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--harpia-rust-ink)] outline-none motion-safe:transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          >
            Git settings
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </button>
        </div>

        <div className="divide-y divide-border/60">
          <QuickToggleRow
            id="qs-auto-name-branch"
            label="Auto-name branches"
            hint="From your first prompt"
            checked={Boolean(settings.autoRenameWorktreeOnFirstPrompt)}
            onChange={(checked) => patch({ autoRenameWorktreeOnFirstPrompt: checked })}
          />
          <QuickToggleRow
            id="qs-refresh-base"
            label="Refresh base branch"
            hint="Before creating a worktree"
            checked={Boolean(settings.refreshBaseBranchOnCreate)}
            onChange={(checked) => patch({ refreshBaseBranchOnCreate: checked })}
          />
          <QuickToggleRow
            id="qs-isolate-history"
            label="Isolate shell history"
            hint="Scoped per worktree"
            checked={Boolean(settings.isolateTerminalHistoryByWorktree)}
            onChange={(checked) => patch({ isolateTerminalHistoryByWorktree: checked })}
          />
        </div>
      </section>

      {/* 5. Keyboard Shortcuts & Command Palette */}
      <QuickShortcutsCard onOpenShortcuts={() => onOpenHub('shortcuts')} />
    </div>
  )
}

function QuickShortcutsCard({
  onOpenShortcuts
}: {
  onOpenShortcuts: () => void
}): React.JSX.Element {
  const commandPalette = useOptionalShortcutLabel('app.commandPalette')
  const shortcuts = useOptionalShortcutLabel('app.shortcuts')
  const searchEverything = useOptionalShortcutLabel('worktree.palette')
  const quickOpen = useOptionalShortcutLabel('worktree.quickOpen')
  const newWorktree = useOptionalShortcutLabel('workspace.create')
  const toggleTheme = useOptionalShortcutLabel('app.toggleTheme')

  const items: Array<{ label: string; keys: string | null; onClick?: () => void }> = [
    { label: 'Command Palette', keys: commandPalette, onClick: openCommandPalette },
    { label: 'Keyboard Shortcuts', keys: shortcuts, onClick: onOpenShortcuts },
    { label: 'Search Everything', keys: searchEverything },
    { label: 'Go to File', keys: quickOpen },
    { label: 'Create Worktree', keys: newWorktree },
    { label: 'Toggle Theme', keys: toggleTheme }
  ]

  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between gap-2 pb-3">
        <div className="flex items-center gap-2">
          <Keyboard className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">
            Keyboard Shortcuts &amp; Command Palette
          </h2>
        </div>
        <button
          type="button"
          onClick={onOpenShortcuts}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--harpia-rust-ink)] outline-none motion-safe:transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
        >
          All shortcuts
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </button>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((item) => {
          const inner = (
            <>
              <span className="truncate text-xs text-foreground">{item.label}</span>
              {item.keys ? (
                <kbd className="shrink-0 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                  {item.keys}
                </kbd>
              ) : null}
            </>
          )
          return item.onClick ? (
            <button
              key={item.label}
              type="button"
              onClick={item.onClick}
              className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-background/60 px-2.5 py-2 text-left transition-colors hover:border-[var(--harpia-rust-ring)] hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              {inner}
            </button>
          ) : (
            <div
              key={item.label}
              className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/40 px-2.5 py-2"
            >
              {inner}
            </div>
          )
        })}
      </div>
    </section>
  )
}
