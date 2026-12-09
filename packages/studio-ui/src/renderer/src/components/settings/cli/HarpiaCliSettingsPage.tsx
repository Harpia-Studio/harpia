import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  AgentPolicyTier,
  ControlAuditEntry,
  ControlAuditOutcome,
  PolicyRuleEntry,
  SystemInfo
} from '@harpia/protocol'
import {
  Activity,
  Check,
  ChevronRight,
  Copy,
  KeyRound,
  Layers,
  Lock,
  Plug,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  Terminal,
  Wrench
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { Skeleton, TopProgressBar } from '@/components/ui/skeleton'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'

type CliPageTab = 'overview' | 'cli' | 'logs' | 'policy'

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

const CLI_CAPABILITIES = [
  {
    icon: Layers,
    title: 'Workspace & UI Automation',
    description:
      'Inspect the live window state, switch workbench tabs, jump to any Settings view, and script repeatable local workflows from your shell.'
  },
  {
    icon: KeyRound,
    title: 'Zero-Plaintext Vault Operations',
    description:
      'Request new secrets through the human-only modal and check Vault status without ever exposing raw credentials to terminal history or AI agents.'
  },
  {
    icon: ShieldCheck,
    title: 'Fail-Closed Policy & Audit Trail',
    description:
      'Every CLI call goes through the same security tiers as MCP: sensitive mutations require your direct click, and every call appears live in Activity Logs.'
  },
  {
    icon: Wrench,
    title: 'Diagnostics & Headless Access',
    description:
      'Check local runtime health, channel isolation, and storage integrity with harpia doctor, or pair with remote sessions when working across machines.'
  }
] as const

const CLI_CHEATSHEET_COMMANDS: { label: string; command: string; description: string }[] = [
  {
    label: 'Inspect live UI state',
    command: 'harpia ui state',
    description: 'Read active view, workbench tab, workspace, sidebar, and modal status.'
  },
  {
    label: 'Run environment diagnostics',
    command: 'harpia doctor',
    description: 'Verify local runtime, storage, vault posture, and channel isolation.'
  },
  {
    label: 'Switch workbench tab',
    command: 'harpia ui tab terminal --wait-ack',
    description: 'Dispatch a typed UI command and wait for acknowledgement from the live window.'
  },
  {
    label: 'Open Settings to Vault',
    command: 'harpia ui settings --tab vault',
    description: 'Navigate the live Harpia UI to any Settings section.'
  },
  {
    label: 'Inspect Security Policy rules',
    command: 'harpia control policy --prefix vault.',
    description: 'List fail-closed policy tiers for governed RPC methods.'
  },
  {
    label: 'View live usage logs',
    command: 'harpia control logs --limit 50',
    description: 'Inspect caller identity, method, outcome, and latency from your terminal.'
  },
  {
    label: 'Request a Human-Only secret',
    command: 'harpia control request-secret STRIPE_API_KEY --reason "Local webhook testing"',
    description: 'Opens the human-only modal so you seal the value straight into the encrypted Vault.'
  }
]

const MCP_TOOLS = [
  { name: 'harpia_control_catalog', summary: 'List all RPC methods and fail-closed policy tiers' },
  { name: 'harpia_control_audit', summary: 'Read live CLI and MCP usage audit logs' },
  { name: 'harpia_approval_list', summary: 'List pending or recent approval requests (codes redacted)' },
  { name: 'harpia_approval_wait', summary: 'Wait for human decision on a pending approval request' },
  { name: 'harpia_ui_state', summary: 'Read live Harpia UI snapshot' },
  { name: 'harpia_ui_dispatch', summary: 'Control tabs, views, workspaces, sidebar, and settings' },
  { name: 'harpia_settings_get', summary: 'Read non-secret settings' },
  {
    name: 'harpia_settings_set',
    summary: 'Update settings (human authorization for sensitive keys; hard deny for guard bypass)'
  },
  { name: 'harpia_profile_list', summary: 'List isolated local profiles and active profile' },
  { name: 'harpia_project_list', summary: 'List registered Git and folder projects' },
  { name: 'harpia_project_add', summary: 'Register a local Git repository or folder project' },
  { name: 'harpia_workspace_list', summary: 'List active or soft-deleted workspaces' },
  { name: 'harpia_workspace_create', summary: 'Create an isolated Git worktree or folder workspace' },
  { name: 'harpia_workspace_sleep', summary: 'Put a workspace to sleep or wake it up' },
  { name: 'harpia_workspace_search', summary: 'Fast native Ripgrep search inside a workspace' },
  { name: 'harpia_file_list', summary: 'List files and directories inside a workspace' },
  { name: 'harpia_file_read', summary: 'Read a workspace file with SHA-256 digest' },
  { name: 'harpia_file_write', summary: 'Atomically write a workspace file with optional CAS guard' },
  { name: 'harpia_git_status', summary: 'Inspect live Git status, changed files, and upstream tracking' },
  { name: 'harpia_git_diff', summary: 'Read unified Git diff (uncommitted, staged, or branch)' },
  { name: 'harpia_git_branches', summary: 'List, create, checkout, rename, or delete branches' },
  { name: 'harpia_git_stage_commit', summary: 'Stage/unstage files or commit staged changes' },
  { name: 'harpia_git_sync', summary: 'Fetch, pull, or push (push requires human approval)' },
  { name: 'harpia_terminal_list', summary: 'List active PTY terminals and listening dev ports' },
  { name: 'harpia_terminal_create', summary: 'Spawn a new PTY terminal in a workspace' },
  { name: 'harpia_terminal_write', summary: 'Send input or commands to an active PTY terminal' },
  { name: 'harpia_terminal_read', summary: 'Read recent terminal scrollback output' },
  { name: 'harpia_terminal_wait', summary: 'Wait for a pattern or process exit on a terminal' },
  { name: 'harpia_terminal_kill', summary: 'Stop and kill a PTY terminal session' },
  { name: 'harpia_agent_list', summary: 'List agent catalog, installed agents, and account metadata' },
  { name: 'harpia_chat_sessions', summary: 'List, create, read, send, or run native chat turns' },
  { name: 'harpia_orchestration', summary: 'Drive multi-agent orchestration runs, tasks, mail, and gates' },
  { name: 'harpia_vault_status', summary: 'Read Vault metadata only (structurally zero plaintext)' },
  { name: 'harpia_vault_cli_run', summary: 'Run a sealed CLI Vault profile with output scrubbing' },
  {
    name: 'harpia_vault_request_secret',
    summary: 'Prompt user in human-only modal to seal a secret value'
  },
  { name: 'harpia_memory', summary: 'Read, write, search, or lint AI Memory wiki pages' },
  { name: 'harpia_automations', summary: 'List automations, inspect runs, tick, or trigger events' },
  { name: 'harpia_browser', summary: 'Manage isolated Chromium CDP browser sessions' },
  { name: 'harpia_diagnostics', summary: 'Run doctor, inspect spans, query telemetry, and stats' },
  { name: 'harpia_rpc_call', summary: 'Invoke any governed RPC with optional approval grant' }
]

const MCP_RESOURCES = [
  'harpia://system/info',
  'harpia://ui/state',
  'harpia://settings',
  'harpia://policy/tiers',
  'harpia://projects',
  'harpia://workspaces',
  'harpia://terminals',
  'harpia://agents',
  'harpia://vault/status',
  'harpia://diagnostics/doctor'
]

const TIER_META: Record<AgentPolicyTier, { label: string; badgeClass: string }> = {
  auto_allow: {
    label: 'Auto Allow',
    badgeClass: 'border-border bg-muted/60 text-foreground/85'
  },
  workspace_scoped: {
    label: 'Workspace',
    badgeClass: 'border-border bg-background text-muted-foreground'
  },
  require_human_approval: {
    label: 'Approval Modal',
    badgeClass:
      'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
  },
  require_strong_2fa: {
    label: 'Human-Only',
    badgeClass:
      'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
  },
  hard_deny: {
    label: 'Hard Deny',
    badgeClass: 'border-destructive/40 bg-destructive/10 text-destructive'
  }
}

const OUTCOME_META: Record<ControlAuditOutcome, { label: string; badgeClass: string }> = {
  allowed: {
    label: 'Allowed',
    badgeClass: 'border-border bg-muted/60 text-foreground/85'
  },
  approval_required: {
    label: 'Approval Needed',
    badgeClass:
      'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
  },
  approved_and_executed: {
    label: 'Approved',
    badgeClass:
      'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
  },
  policy_denied: {
    label: 'Denied',
    badgeClass: 'border-destructive/40 bg-destructive/10 text-destructive'
  },
  error: {
    label: 'Error',
    badgeClass: 'border-destructive/40 bg-destructive/10 text-destructive'
  }
}

const FALLBACK_BADGE = {
  badgeClass: 'border-border bg-muted/40 text-muted-foreground'
}

function getTierMeta(tier: string): { label: string; badgeClass: string } {
  return TIER_META[tier as AgentPolicyTier] ?? { label: tier, ...FALLBACK_BADGE }
}

function getOutcomeMeta(outcome: string): { label: string; badgeClass: string } {
  return OUTCOME_META[outcome as ControlAuditOutcome] ?? { label: outcome, ...FALLBACK_BADGE }
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return ''
  }
}

export function HarpiaCliSettingsPage(): React.JSX.Element {
  const transport = useHarpiaTransport()
  const [activeTab, setActiveTab] = useState<CliPageTab>('overview')
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null)
  const [policyRules, setPolicyRules] = useState<PolicyRuleEntry[]>([])
  const [auditEntries, setAuditEntries] = useState<ControlAuditEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const [mcpDetailsOpen, setMcpDetailsOpen] = useState(false)
  const [moreCliOpen, setMoreCliOpen] = useState(false)

  const [policyQuery, setPolicyQuery] = useState('')
  const [tierFilter, setTierFilter] = useState<AgentPolicyTier | 'all'>('all')
  const [logQuery, setLogQuery] = useState('')
  const [outcomeFilter, setOutcomeFilter] = useState<ControlAuditOutcome | 'all'>('all')

  const loadLiveInfo = useCallback(async () => {
    if (!transport) return
    setLoading(true)
    try {
      const [info, rules, logs] = await Promise.all([
        transport.call<SystemInfo>('system.info', {}).catch(() => null),
        transport.call<PolicyRuleEntry[]>('control.policy.list', {}).catch(() => []),
        transport.call<ControlAuditEntry[]>('control.audit.list', { limit: 200 }).catch(() => [])
      ])
      if (info) setSystemInfo(info)
      if (Array.isArray(rules)) setPolicyRules(rules)
      if (Array.isArray(logs)) setAuditEntries(logs)
    } finally {
      setLoading(false)
      setHasLoaded(true)
    }
  }, [transport])

  useEffect(() => {
    void loadLiveInfo()
  }, [loadLiveInfo])

  useEffect(() => {
    if (!transport?.subscribe) return
    return transport.subscribe('control.audit.entry', (evt) => {
      const entry = evt.payload as ControlAuditEntry | null
      if (!entry || typeof entry.id !== 'string') return
      setAuditEntries((prev) => [entry, ...prev.filter((e) => e.id !== entry.id)].slice(0, 200))
    })
  }, [transport])

  const copyText = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      window.setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1600)
    } catch {
      // Clipboard may be unavailable in non-secure contexts.
    }
  }, [])

  const tierCounts = useMemo(() => {
    const counts: Record<AgentPolicyTier, number> = {
      auto_allow: 0,
      workspace_scoped: 0,
      require_human_approval: 0,
      require_strong_2fa: 0,
      hard_deny: 0
    }
    for (const r of policyRules) {
      if (r.tier in counts) counts[r.tier] += 1
    }
    return counts
  }, [policyRules])

  const filteredRules = useMemo(() => {
    const q = policyQuery.trim().toLowerCase()
    return policyRules.filter((r) => {
      if (tierFilter !== 'all' && r.tier !== tierFilter) return false
      if (!q) return true
      return r.method.toLowerCase().includes(q) || r.reason.toLowerCase().includes(q)
    })
  }, [policyQuery, policyRules, tierFilter])

  const filteredLogs = useMemo(() => {
    const q = logQuery.trim().toLowerCase()
    return auditEntries.filter((entry) => {
      if (outcomeFilter !== 'all' && entry.outcome !== outcomeFilter) return false
      if (!q) return true
      return (
        entry.method.toLowerCase().includes(q) ||
        entry.summary.toLowerCase().includes(q) ||
        (entry.callerAgent ?? '').toLowerCase().includes(q) ||
        entry.callerKind.toLowerCase().includes(q)
      )
    })
  }, [auditEntries, logQuery, outcomeFilter])

  const renderCommandRow = (item: { label: string; command: string; description: string }) => (
    <div
      key={item.command}
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/80 bg-background/70 px-3.5 py-2.5"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="text-xs font-medium text-foreground">{item.label}</div>
        <div className="truncate font-mono text-xs text-[var(--harpia-rust-ink)]">
          {item.command}
        </div>
        <div className="text-xs text-muted-foreground">{item.description}</div>
      </div>
      <button
        type="button"
        onClick={() => void copyText(item.command, item.command)}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground outline-none motion-safe:transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
      >
        {copiedId === item.command ? (
          <Check className="size-3.5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
        )}
        <span>{copiedId === item.command ? 'Copied' : 'Copy'}</span>
      </button>
    </div>
  )

  return (
    <div className="space-y-5">
      {/* Compact Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Terminal className="size-5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
            <h1 className="text-xl font-semibold tracking-tight text-foreground">CLI &amp; MCP</h1>
          </div>
          <p className="text-sm text-muted-foreground">
            Connect AI agents over MCP or run governed commands from your terminal.
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-xs text-muted-foreground">
            {hasLoaded ? (
              <>
                <span className="font-mono text-foreground/90">
                  harpia{systemInfo ? ` · ${systemInfo.channel} v${systemInfo.appVersion}` : ''}
                </span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{policyRules.length} governed RPCs</span>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <Lock className="size-3 text-muted-foreground" aria-hidden="true" />
                  Zero-plaintext vault
                </span>
              </>
            ) : (
              <>
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-3.5 w-24" />
                <Skeleton className="h-3.5 w-28" />
              </>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadLiveInfo()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
        >
          <RefreshCw
            aria-hidden="true"
            className={cn(
              'size-3.5',
              loading && 'motion-safe:animate-spin motion-reduce:animate-none'
            )}
          />
          <span>Refresh</span>
        </button>
      </div>

      {/* Section Tabs: MCP, CLI, Activity Logs, Security Policy */}
      <TopProgressBar active={hasLoaded && loading} label="Refreshing CLI status" className="rounded-full" />
      <div
        role="tablist"
        aria-label="CLI and MCP sections"
        className="flex flex-wrap items-center gap-1.5 border-b border-border pb-2"
      >
        {(
          [
            { id: 'overview', label: 'MCP', icon: Plug },
            { id: 'cli', label: 'CLI', icon: Terminal },
            { id: 'logs', label: `Activity Logs (${auditEntries.length})`, icon: Activity },
            { id: 'policy', label: `Security Policy (${policyRules.length})`, icon: Shield }
          ] as const
        ).map((tab) => {
          const Icon = tab.icon
          const selected = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] motion-safe:active:scale-[0.98] motion-reduce:transition-none',
                selected
                  ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground'
              )}
            >
              <Icon
                aria-hidden="true"
                className={cn('size-3.5', selected && 'text-[var(--harpia-rust-ink)]')}
              />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </div>

      {/* Tab 1: MCP & Setup (essential config visible; tools & resources collapsed) */}
      {activeTab === 'overview' ? (
        <div className="space-y-4">
          <section className="space-y-3.5 rounded-xl border border-border bg-card/60 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Plug className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-foreground">MCP Server Config</h2>
              </div>
              <button
                type="button"
                onClick={() => void copyText('mcp-json', MCP_SNIPPET)}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
              >
                {copiedId === 'mcp-json' ? (
                  <Check className="size-3.5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
                <span>{copiedId === 'mcp-json' ? 'Copied' : 'Copy MCP Config'}</span>
              </button>
            </div>

            <p className="text-xs leading-relaxed text-muted-foreground">
              Harpia&apos;s local control bridge is already active whenever this window is open.
              Paste this config into your AI client (Claude Code, Codex, Cursor, Windsurf, or
              Antigravity) and it will automatically launch{' '}
              <code className="font-mono text-foreground/90">harpia mcp serve</code> over{' '}
              <code className="font-mono">stdio</code> in the background.
            </p>

            <pre className="overflow-x-auto rounded-lg border border-border bg-background/90 p-3.5 font-mono text-xs leading-relaxed text-foreground">
              {MCP_SNIPPET}
            </pre>
          </section>

          <section className="rounded-xl border border-border bg-card/40">
            <button
              type="button"
              aria-expanded={mcpDetailsOpen}
              aria-controls="harpia-mcp-details-panel"
              onClick={() => setMcpDetailsOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              <span>
                Exposed MCP tools &amp; resources ({MCP_TOOLS.length + MCP_RESOURCES.length})
              </span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                  mcpDetailsOpen && 'rotate-90 text-foreground'
                )}
              />
            </button>

            {mcpDetailsOpen ? (
              <div
                id="harpia-mcp-details-panel"
                className="grid gap-4 border-t border-border p-4 md:grid-cols-2"
              >
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-foreground">
                    Tools ({MCP_TOOLS.length})
                  </div>
                  <div className="space-y-1.5">
                    {MCP_TOOLS.map((tool) => (
                      <div
                        key={tool.name}
                        className="rounded-lg border border-border/70 bg-background/60 px-3 py-2"
                      >
                        <div className="font-mono text-xs font-medium text-foreground">
                          {tool.name}
                        </div>
                        <div className="text-xs text-muted-foreground">{tool.summary}</div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-foreground">
                    Resources ({MCP_RESOURCES.length})
                  </div>
                  <div className="space-y-1.5">
                    {MCP_RESOURCES.map((uri) => (
                      <div
                        key={uri}
                        className="rounded-lg border border-border/70 bg-background/60 px-3 py-2 font-mono text-xs text-foreground"
                      >
                        {uri}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* Tab 2: CLI (informational overview first; command cheatsheet collapsed) */}
      {activeTab === 'cli' ? (
        <div className="space-y-4">
          <section className="space-y-4 rounded-xl border border-border bg-card/60 p-5">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <Terminal className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-foreground">
                  Control your live Harpia workspace from any terminal
                </h2>
              </div>
              <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground">
                The <code className="font-mono text-foreground/90">harpia</code> CLI is a native
                Rust companion binary that automatically discovers this running window. Use it to
                script workflows, inspect live state, run diagnostics, or integrate Harpia into your
                shell and hooks while keeping every action governed by policy.
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              {CLI_CAPABILITIES.map((cap) => {
                const Icon = cap.icon
                return (
                  <div
                    key={cap.title}
                    className="space-y-1.5 rounded-lg border border-border/80 bg-background/70 p-3.5"
                  >
                    <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                      <Icon
                        className="size-3.5 shrink-0 text-[var(--harpia-rust-ink)]"
                        aria-hidden="true"
                      />
                      <span>{cap.title}</span>
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {cap.description}
                    </p>
                  </div>
                )
              })}
            </div>
          </section>

          <section className="rounded-xl border border-border bg-card/40">
            <button
              type="button"
              aria-expanded={moreCliOpen}
              aria-controls="harpia-more-cli-panel"
              onClick={() => setMoreCliOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              <span>Command cheatsheet ({CLI_CHEATSHEET_COMMANDS.length})</span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                  moreCliOpen && 'rotate-90 text-foreground'
                )}
              />
            </button>

            {moreCliOpen ? (
              <div id="harpia-more-cli-panel" className="space-y-2 border-t border-border p-4">
                {CLI_CHEATSHEET_COMMANDS.map(renderCommandRow)}
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* Tab 3: Activity Logs (page-level scroll only, no inner scroll box) */}
      {activeTab === 'logs' ? (
        <section className="space-y-4 rounded-xl border border-border bg-card/60 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Activity className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-foreground">Activity Logs</h2>
            </div>
            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                type="text"
                value={logQuery}
                onChange={(e) => setLogQuery(e.target.value)}
                placeholder="Filter by agent or method..."
                className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-[var(--harpia-rust-ring)] focus:ring-2 focus:ring-[var(--harpia-rust-ring)]"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setOutcomeFilter('all')}
              className={cn(
                'rounded-md border px-2.5 py-1 text-xs font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
                outcomeFilter === 'all'
                  ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-foreground'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground'
              )}
            >
              All ({auditEntries.length})
            </button>
            {(Object.keys(OUTCOME_META) as ControlAuditOutcome[]).map((outcome) => (
              <button
                key={outcome}
                type="button"
                onClick={() => setOutcomeFilter(outcome)}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-xs font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
                  outcomeFilter === outcome
                    ? OUTCOME_META[outcome].badgeClass
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                )}
              >
                {OUTCOME_META[outcome].label}
              </button>
            ))}
          </div>

          <div className="divide-y divide-border/70 rounded-lg border border-border bg-background/70">
            {filteredLogs.length === 0 ? (
              <div className="space-y-1.5 p-8 text-center">
                <div className="text-xs font-medium text-foreground">No CLI or MCP calls yet</div>
                <p className="text-xs text-muted-foreground">
                  Run any <code className="font-mono">harpia</code> command or MCP tool call to see
                  live caller identity, policy tier, outcome, and latency here.
                </p>
              </div>
            ) : (
              filteredLogs.map((entry) => (
                <div
                  key={entry.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatTime(entry.timestampMs)}
                      </span>
                      <span className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                        {entry.callerAgent
                          ? `${entry.callerKind}:${entry.callerAgent}`
                          : entry.callerKind}
                      </span>
                      <span className="font-mono font-medium text-foreground">{entry.method}</span>
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {entry.summary}
                      {entry.approvalGrantId ? ` · grant ${entry.approvalGrantId.slice(0, 10)}` : ''}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {entry.durationMs}ms
                    </span>
                    <span
                      className={cn(
                        'rounded-md border px-2 py-0.5 font-mono text-[10px]',
                        getTierMeta(entry.tier).badgeClass
                      )}
                    >
                      {getTierMeta(entry.tier).label}
                    </span>
                    <span
                      className={cn(
                        'rounded-md border px-2 py-0.5 font-mono text-[10px]',
                        getOutcomeMeta(entry.outcome).badgeClass
                      )}
                    >
                      {getOutcomeMeta(entry.outcome).label}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      ) : null}

      {/* Tab 4: Security Policy (page-level scroll only, no inner scroll box) */}
      {activeTab === 'policy' ? (
        <section className="space-y-4 rounded-xl border border-border bg-card/60 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Shield className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-foreground">Security Policy</h2>
            </div>
            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                type="text"
                value={policyQuery}
                onChange={(e) => setPolicyQuery(e.target.value)}
                placeholder="Filter RPC methods..."
                className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-[var(--harpia-rust-ring)] focus:ring-2 focus:ring-[var(--harpia-rust-ring)]"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setTierFilter('all')}
              className={cn(
                'rounded-md border px-2.5 py-1 text-xs font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
                tierFilter === 'all'
                  ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-foreground'
                  : 'border-border bg-background text-muted-foreground hover:text-foreground'
              )}
            >
              All ({policyRules.length})
            </button>
            {(Object.keys(TIER_META) as AgentPolicyTier[]).map((tier) => (
              <button
                key={tier}
                type="button"
                onClick={() => setTierFilter(tier)}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-xs font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
                  tierFilter === tier
                    ? TIER_META[tier].badgeClass
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                )}
              >
                {TIER_META[tier].label} ({tierCounts[tier]})
              </button>
            ))}
          </div>

          <div className="divide-y divide-border/70 rounded-lg border border-border bg-background/70">
            {filteredRules.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                No RPC methods match your filter.
              </div>
            ) : (
              filteredRules.map((rule) => (
                <div
                  key={rule.method}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-mono font-medium text-foreground">{rule.method}</span>
                    <span className="ml-2 text-muted-foreground">{rule.reason}</span>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded-md border px-2 py-0.5 font-mono text-[10px]',
                      getTierMeta(rule.tier).badgeClass
                    )}
                  >
                    {getTierMeta(rule.tier).label}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      ) : null}
    </div>
  )
}
