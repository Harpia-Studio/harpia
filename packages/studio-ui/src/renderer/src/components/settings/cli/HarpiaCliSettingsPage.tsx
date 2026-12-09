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
  Copy,
  KeyRound,
  Lock,
  Plug,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Terminal
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'

type CliPageTab = 'overview' | 'logs' | 'cli' | 'policy'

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

const CLI_EXAMPLES: { label: string; command: string; description: string }[] = [
  {
    label: 'Start native MCP server',
    command: 'harpia mcp serve',
    description: 'Expose governed Harpia tools & resources over stdio JSON-RPC 2.0.'
  },
  {
    label: 'Inspect live UI state',
    command: 'harpia ui state',
    description: 'Read active view, workbench tab, workspace, sidebar, and modal status.'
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
    label: 'Update a setting',
    command: `harpia settings set appearance.theme '"dark"'`,
    description: 'Non-sensitive keys apply directly; vault.* and security.* require 2FA modal approval.'
  },
  {
    label: 'Inspect Agent Control policy',
    command: 'harpia control policy --prefix vault.',
    description: 'List fail-closed policy tiers for every RPC method in Harpia.'
  },
  {
    label: 'View live CLI & MCP usage logs',
    command: 'harpia control logs --limit 50',
    description: 'Inspect who called Harpia via CLI/MCP, which method ran, outcome, and latency.'
  },
  {
    label: 'Request a Human-Only secret',
    command: 'harpia control request-secret STRIPE_API_KEY --reason "Local webhook testing"',
    description: 'Opens the 2FA modal so you type the value straight into the encrypted Vault; AI never sees it.'
  },
  {
    label: 'Run environment diagnostics',
    command: 'harpia doctor',
    description: 'Verify local runtime, storage, vault posture, and channel isolation.'
  }
]

const MCP_TOOLS = [
  { name: 'harpia_control_catalog', summary: 'List all RPC methods and fail-closed policy tiers' },
  { name: 'harpia_ui_state', summary: 'Read live Harpia UI snapshot' },
  { name: 'harpia_ui_dispatch', summary: 'Control tabs, views, workspaces, sidebar, settings, and banners' },
  { name: 'harpia_settings_get', summary: 'Read non-secret settings' },
  { name: 'harpia_settings_set', summary: 'Update settings (2FA modal for sensitive keys; HardDeny for guard bypass)' },
  { name: 'harpia_vault_status', summary: 'Read Vault metadata only (structurally zero plaintext)' },
  { name: 'harpia_vault_request_secret', summary: 'Prompt user in protected 2FA modal to enter a secret value' },
  { name: 'harpia_approval_wait', summary: 'Wait for human decision on a pending approval request' },
  { name: 'harpia_rpc_call', summary: 'Invoke any governed RPC with optional approval grant or wait' }
] as const

const MCP_RESOURCES = [
  'harpia://ui/state',
  'harpia://settings',
  'harpia://policy/tiers',
  'harpia://workspaces'
] as const

const TIER_META: Record<
  AgentPolicyTier,
  { label: string; badgeClass: string; description: string }
> = {
  auto_allow: {
    label: 'Auto Allow',
    badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    description: 'Read-only inspection and metadata queries'
  },
  workspace_scoped: {
    label: 'Workspace',
    badgeClass: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
    description: 'Normal workspace, terminal, and UI actions'
  },
  require_human_approval: {
    label: 'Approval Modal',
    badgeClass: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
    description: 'Requires explicit human approval in modal'
  },
  require_strong_2fa: {
    label: 'Strong 2FA',
    badgeClass: 'border-[#D9531E]/50 bg-[#D9531E]/15 text-[#ff8a5b]',
    description: 'Requires 6-digit 2FA challenge code in modal'
  },
  hard_deny: {
    label: 'Hard Deny',
    badgeClass: 'border-red-500/40 bg-red-500/15 text-red-300',
    description: 'Structurally forbidden for AI even with approval'
  }
}

const OUTCOME_META: Record<ControlAuditOutcome, { label: string; badgeClass: string }> = {
  allowed: {
    label: 'Allowed',
    badgeClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
  },
  approval_required: {
    label: '2FA Pending',
    badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-300'
  },
  approved_and_executed: {
    label: '2FA Approved',
    badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
  },
  policy_denied: {
    label: 'Policy Denied',
    badgeClass: 'border-red-500/40 bg-red-500/15 text-red-300'
  },
  error: {
    label: 'Error',
    badgeClass: 'border-zinc-500/40 bg-zinc-500/15 text-zinc-300'
  }
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return String(ms)
  }
}

export function HarpiaCliSettingsPage(): React.JSX.Element {
  const transport = useHarpiaTransport()
  const [activeTab, setActiveTab] = useState<CliPageTab>('overview')
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null)
  const [policyRules, setPolicyRules] = useState<PolicyRuleEntry[]>([])
  const [auditEntries, setAuditEntries] = useState<ControlAuditEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [policyQuery, setPolicyQuery] = useState('')
  const [tierFilter, setTierFilter] = useState<AgentPolicyTier | 'all'>('all')
  const [logQuery, setLogQuery] = useState('')
  const [outcomeFilter, setOutcomeFilter] = useState<ControlAuditOutcome | 'all'>('all')
  const [demoNotice, setDemoNotice] = useState<string | null>(null)

  const loadLiveInfo = useCallback(async () => {
    if (!transport) return
    setLoading(true)
    try {
      const [info, rules, logs] = await Promise.all([
        transport.systemInfo().catch(() => null),
        transport.call<PolicyRuleEntry[]>('control.policy.list').catch(() => []),
        transport.call<ControlAuditEntry[]>('control.audit.list', { limit: 150 }).catch(() => [])
      ])
      if (info) setSystemInfo(info)
      if (Array.isArray(rules)) setPolicyRules(rules)
      if (Array.isArray(logs)) setAuditEntries(logs)
    } finally {
      setLoading(false)
    }
  }, [transport])

  useEffect(() => {
    void loadLiveInfo()
  }, [loadLiveInfo])

  // Subscribe to real-time CLI/MCP audit log entries so usage appears live without refreshing.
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

  const triggerTestSecretModal = useCallback(async () => {
    if (!transport) return
    setDemoNotice(null)
    try {
      await transport.call('vault.secret.requestFromUser', {
        name: 'DEMO_TEST_SECRET',
        scope: 'global',
        reason: 'Preview of the Human-Only 2FA Secret Entry modal from Settings -> CLI & MCP'
      })
      setDemoNotice('Opened 2FA Human-Only Secret modal. You can safely deny it to close.')
    } catch (err) {
      setDemoNotice(err instanceof Error ? err.message : String(err))
    }
  }, [transport])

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

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Terminal className="size-5 text-[#D9531E]" />
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              CLI &amp; MCP Control
            </h1>
          </div>
          <p className="text-sm text-muted-foreground">
            Control Harpia Studio from your terminal or any MCP-compatible AI agent with live usage
            logs, fail-closed policy tiers, 2FA modal approvals, and zero-plaintext secret protection.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadLiveInfo()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Live Posture Summary */}
      <section className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-border bg-card/60 p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            CLI Binary &amp; Channel
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-base font-semibold text-foreground">harpia</span>
            {systemInfo ? (
              <span className="rounded bg-[#D9531E]/15 px-1.5 py-0.5 font-mono text-[11px] text-[#ff8a5b]">
                {systemInfo.channel} · v{systemInfo.appVersion}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Auto-discovers this live window via <code className="font-mono">control.json</code>{' '}
            (0600, 256-bit Bearer token).
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card/60 p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Governed Surface &amp; Logs
          </div>
          <div className="mt-1.5 font-mono text-base font-semibold text-foreground">
            {policyRules.length} RPCs · {auditEntries.length} events
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Every CLI &amp; MCP call is policy-checked fail-closed and recorded in the live activity
            log.
          </p>
        </div>

        <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/15 p-4">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-emerald-300">
            <Lock className="size-3.5" />
            Zero-Plaintext Guarantee
          </div>
          <div className="mt-1.5 text-sm font-semibold text-foreground">
            Secrets are never readable by AI
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Even with user approval, no CLI or MCP endpoint can read plaintext secret values.
          </p>
        </div>
      </section>

      {/* Section Tabs */}
      <div
        role="tablist"
        aria-label="CLI and MCP sections"
        className="flex flex-wrap items-center gap-1.5 border-b border-border pb-2"
      >
        {(
          [
            { id: 'overview', label: 'MCP & Setup', icon: Plug },
            { id: 'logs', label: `Activity Logs (${auditEntries.length})`, icon: Activity },
            { id: 'cli', label: 'CLI Reference', icon: Terminal },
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
                'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                selected
                  ? 'border-[#D9531E]/50 bg-[#D9531E]/15 text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground'
              )}
            >
              <Icon className={cn('size-3.5', selected && 'text-[#D9531E]')} />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </div>

      {/* Tab 1: MCP & Setup */}
      {activeTab === 'overview' ? (
        <section className="rounded-xl border border-border bg-card/50 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Plug className="size-4 text-[#D9531E]" />
              <h2 className="text-sm font-semibold text-foreground">
                Connect AI Agents via Native MCP Server
              </h2>
            </div>
            <button
              type="button"
              onClick={() => void copyText('mcp-json', MCP_SNIPPET)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
            >
              {copiedId === 'mcp-json' ? (
                <Check className="size-3.5 text-emerald-400" />
              ) : (
                <Copy className="size-3.5" />
              )}
              <span>{copiedId === 'mcp-json' ? 'Copied JSON' : 'Copy MCP Config'}</span>
            </button>
          </div>

          <p className="text-xs text-muted-foreground">
            Add this block to your MCP client configuration (Claude Code, Codex, Cursor, Windsurf,
            or Antigravity). All calls run over <code className="font-mono">stdio</code> as{' '}
            <code className="font-mono">agent_mcp</code> and automatically connect to this Harpia
            Desktop window.
          </p>

          <pre className="overflow-x-auto rounded-lg border border-border bg-background p-3.5 font-mono text-xs text-foreground">
            {MCP_SNIPPET}
          </pre>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <div className="text-xs font-medium text-foreground">
                Exposed MCP Tools ({MCP_TOOLS.length})
              </div>
              <div className="space-y-1.5">
                {MCP_TOOLS.map((tool) => (
                  <div
                    key={tool.name}
                    className="rounded-lg border border-border/70 bg-background/60 px-3 py-2"
                  >
                    <div className="font-mono text-xs font-medium text-foreground">{tool.name}</div>
                    <div className="text-[11px] text-muted-foreground">{tool.summary}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-3">
              <div className="space-y-2">
                <div className="text-xs font-medium text-foreground">
                  Exposed MCP Resources ({MCP_RESOURCES.length})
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

              <div className="rounded-lg border border-[#D9531E]/40 bg-[#D9531E]/5 p-3.5 space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <KeyRound className="size-3.5 text-[#D9531E]" />
                  Human-Only Secret Entry &amp; 2FA Modal
                </div>
                <p className="text-xs text-muted-foreground">
                  When an agent needs a new secret or tries to change Vault/Security settings,
                  Harpia opens a protected 2FA modal that only you can approve directly in this
                  window.
                </p>
                <button
                  type="button"
                  onClick={() => void triggerTestSecretModal()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#e55e28]"
                >
                  <ShieldAlert className="size-3.5" />
                  <span>Preview 2FA Secret Modal</span>
                </button>
                {demoNotice ? (
                  <p className="text-[11px] text-muted-foreground">{demoNotice}</p>
                ) : null}
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {/* Tab 2: Live CLI & MCP Activity Logs */}
      {activeTab === 'logs' ? (
        <section className="rounded-xl border border-border bg-card/50 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Activity className="size-4 text-[#D9531E]" />
              <h2 className="text-sm font-semibold text-foreground">
                Live CLI &amp; MCP Usage Logs
              </h2>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
              <input
                type="text"
                value={logQuery}
                onChange={(e) => setLogQuery(e.target.value)}
                placeholder="Filter by agent, method..."
                className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-[#D9531E]"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setOutcomeFilter('all')}
              className={cn(
                'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                outcomeFilter === 'all'
                  ? 'border-[#D9531E]/60 bg-[#D9531E]/15 text-foreground'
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
                  'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                  outcomeFilter === outcome
                    ? OUTCOME_META[outcome].badgeClass
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                )}
              >
                {OUTCOME_META[outcome].label}
              </button>
            ))}
          </div>

          <div className="max-h-96 overflow-y-auto rounded-lg border border-border bg-background/70 divide-y divide-border/60">
            {filteredLogs.length === 0 ? (
              <div className="p-8 text-center space-y-1.5">
                <div className="text-xs font-medium text-foreground">No CLI or MCP calls yet</div>
                <p className="text-xs text-muted-foreground">
                  Run any <code className="font-mono">harpia ui</code>,{' '}
                  <code className="font-mono">harpia settings</code>,{' '}
                  <code className="font-mono">harpia control</code>, or MCP tool call and it will
                  appear here live with caller identity, policy tier, outcome, and latency.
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
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {formatTime(entry.timestampMs)}
                      </span>
                      <span className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                        {entry.callerAgent
                          ? `${entry.callerKind}:${entry.callerAgent}`
                          : entry.callerKind}
                      </span>
                      <span className="font-mono font-medium text-foreground">{entry.method}</span>
                    </div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {entry.summary}
                      {entry.approvalGrantId ? ` · grant ${entry.approvalGrantId.slice(0, 10)}` : ''}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {entry.durationMs}ms
                    </span>
                    <span
                      className={cn(
                        'rounded border px-2 py-0.5 font-mono text-[10px]',
                        TIER_META[entry.tier].badgeClass
                      )}
                    >
                      {TIER_META[entry.tier].label}
                    </span>
                    <span
                      className={cn(
                        'rounded border px-2 py-0.5 font-mono text-[10px]',
                        OUTCOME_META[entry.outcome].badgeClass
                      )}
                    >
                      {OUTCOME_META[entry.outcome].label}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      ) : null}

      {/* Tab 3: CLI Quick Reference */}
      {activeTab === 'cli' ? (
        <section className="rounded-xl border border-border bg-card/50 p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Terminal className="size-4 text-[#D9531E]" />
            <h2 className="text-sm font-semibold text-foreground">CLI Command Reference</h2>
          </div>
          <div className="space-y-2">
            {CLI_EXAMPLES.map((item) => (
              <div
                key={item.command}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/60 px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-xs font-medium text-foreground">{item.label}</div>
                  <div className="truncate font-mono text-xs text-[#ff8a5b]">{item.command}</div>
                  <div className="text-[11px] text-muted-foreground">{item.description}</div>
                </div>
                <button
                  type="button"
                  onClick={() => void copyText(item.command, item.command)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {copiedId === item.command ? (
                    <Check className="size-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                  <span>{copiedId === item.command ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Tab 4: Interactive Policy Explorer */}
      {activeTab === 'policy' ? (
        <section className="rounded-xl border border-border bg-card/50 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Shield className="size-4 text-[#D9531E]" />
              <h2 className="text-sm font-semibold text-foreground">
                Agent Control Policy Explorer
              </h2>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
              <input
                type="text"
                value={policyQuery}
                onChange={(e) => setPolicyQuery(e.target.value)}
                placeholder="Filter RPC methods..."
                className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-[#D9531E]"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setTierFilter('all')}
              className={cn(
                'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                tierFilter === 'all'
                  ? 'border-[#D9531E]/60 bg-[#D9531E]/15 text-foreground'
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
                  'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                  tierFilter === tier
                    ? TIER_META[tier].badgeClass
                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                )}
              >
                {TIER_META[tier].label} ({tierCounts[tier]})
              </button>
            ))}
          </div>

          <div className="max-h-80 overflow-y-auto rounded-lg border border-border bg-background/70 divide-y divide-border/60">
            {filteredRules.length === 0 ? (
              <div className="p-4 text-center text-xs text-muted-foreground">
                No RPC methods match your filter.
              </div>
            ) : (
              filteredRules.slice(0, 150).map((rule) => (
                <div
                  key={rule.method}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-mono font-medium text-foreground">{rule.method}</span>
                    <span className="ml-2 text-muted-foreground">{rule.reason}</span>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded border px-2 py-0.5 font-mono text-[10px]',
                      TIER_META[rule.tier].badgeClass
                    )}
                  >
                    {TIER_META[rule.tier].label}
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
