import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Check,
  Copy,
  Download,
  History,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Trash2,
  X
} from 'lucide-react'
import type {
  AgentPolicyBrokerInfo,
  GlobalAgentPolicy,
  PolicyAction,
  PolicyAuditEntry,
  PolicyEvalDecision,
  PolicyGrantRecord,
  PolicyHookSnippet,
  PolicyRule,
  PolicyRuleKind
} from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SettingsGroupDisclosure } from '../section-layout/SettingsGroupDisclosure'
import {
  SettingsBadge,
  SettingsRow,
  SettingsSegmentedControl,
  SettingsSwitchRow
} from '../form-controls/SettingsFormControls'
import { getAgentPolicyApi } from './agent-policy-api'
import {
  formatRuleKindLabel,
  formatRuleTargetSummary,
  POLICY_ACTION_OPTIONS,
  PolicyActionBadge,
  PolicyActionSelect,
  PolicyPathChipEditor,
  PolicyRuleKindSelect,
  PolicySimulatorBar
} from './PolicySharedControls'

const HOOK_AGENT_OPTIONS = [
  { value: 'claude', label: 'Claude' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'generic', label: 'Generic' }
] as const

const OPTIONAL_RULE_IDS = new Set(['git-stash-message', 'no-em-dash'])

function RuleRow({
  rule,
  disabled,
  onUpdate
}: {
  rule: PolicyRule
  disabled: boolean
  onUpdate: (patch: Partial<PolicyRule>) => void
}): React.JSX.Element {
  return (
    <div
      data-settings-row=""
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 py-3 transition-opacity',
        !rule.enabled && 'opacity-75'
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <div className="pt-0.5">
          <Switch
            checked={rule.enabled}
            disabled={disabled}
            onCheckedChange={(checked) => onUpdate({ enabled: checked })}
            aria-label={`Toggle ${rule.name}`}
          />
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">{rule.name}</span>
            <span className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
              {rule.id}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{rule.description}</p>
        </div>
      </div>
      <div className="shrink-0 pl-10 sm:pl-0">
        <SettingsSegmentedControl
          ariaLabel={`Action for ${rule.id}`}
          value={rule.action}
          options={POLICY_ACTION_OPTIONS}
          onChange={(action) => onUpdate({ action })}
        />
      </div>
    </div>
  )
}

export function GlobalAgentPolicyPane(): React.JSX.Element {
  const [policy, setPolicy] = useState<GlobalAgentPolicy | null>(null)
  const [broker, setBroker] = useState<AgentPolicyBrokerInfo | null>(null)
  const [grants, setGrants] = useState<PolicyGrantRecord[]>([])
  const [audit, setAudit] = useState<PolicyAuditEntry[]>([])
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [selectedAgent, setSelectedAgent] = useState<string>('claude')
  const [hookSnippet, setHookSnippet] = useState<PolicyHookSnippet | null>(null)
  const [copiedSnippet, setCopiedSnippet] = useState(false)
  const [installingHook, setInstallingHook] = useState(false)
  const [hookInstallStatus, setHookInstallStatus] = useState<string | null>(null)

  const [simMode, setSimMode] = useState<'write' | 'exec'>('write')
  const [simTarget, setSimTarget] = useState('SUMMARY.md')
  const [simResult, setSimResult] = useState<PolicyEvalDecision | null>(null)
  const [simBusy, setSimBusy] = useState(false)

  const [showRuleForm, setShowRuleForm] = useState(false)
  const [newRuleKind, setNewRuleKind] = useState<PolicyRuleKind>('path-write')
  const [newRuleAction, setNewRuleAction] = useState<PolicyAction>('ask')
  const [newRuleName, setNewRuleName] = useState('')
  const [newRuleTarget, setNewRuleTarget] = useState('')
  const [newRuleExempt, setNewRuleExempt] = useState('')
  const [newRuleMessage, setNewRuleMessage] = useState('')
  const [ruleFormError, setRuleFormError] = useState<string | null>(null)

  const [activityTab, setActivityTab] = useState<'grants' | 'audit'>('grants')

  const loadAll = useCallback(async (isRefresh = false) => {
    const api = getAgentPolicyApi()
    if (!api) return
    if (isRefresh) setRefreshing(true)
    try {
      const [pol, brk, gr, aud] = await Promise.all([
        api.getGlobal(),
        api.getBrokerInfo().catch(() => null),
        api.listGrants().catch(() => []),
        api.listAudit(undefined, 25).catch(() => [])
      ])
      setPolicy(pol)
      setBroker(brk)
      setGrants(Array.isArray(gr) ? gr : [])
      setAudit(Array.isArray(aud) ? aud : [])
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (isRefresh) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    const api = getAgentPolicyApi()
    if (!api) return
    setHookInstallStatus(null)
    void api
      .getHookSnippet(selectedAgent)
      .then(setHookSnippet)
      .catch(() => {})
  }, [selectedAgent])

  const persist = async (next: GlobalAgentPolicy): Promise<void> => {
    const api = getAgentPolicyApi()
    if (!api) return
    setSaving(true)
    setError(null)
    try {
      const saved = await api.setGlobal(next)
      setPolicy(saved)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const updateBuiltinRule = (ruleId: string, patch: Partial<PolicyRule>): void => {
    if (!policy) return
    const next: GlobalAgentPolicy = {
      ...policy,
      builtinRules: policy.builtinRules.map((r) => (r.id === ruleId ? { ...r, ...patch } : r))
    }
    void persist(next)
  }

  const handleAddCustomRule = (): void => {
    if (!policy) return
    if (!newRuleName.trim() || !newRuleTarget.trim()) {
      setRuleFormError('Rule name and pattern/target are required.')
      return
    }
    setRuleFormError(null)
    const slug = newRuleName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
    const rule: PolicyRule = {
      id: `global-custom:${slug || Date.now()}`,
      name: newRuleName.trim(),
      description: 'Custom global rule configured in Harpia Settings.',
      enabled: true,
      critical: newRuleAction === 'deny',
      action: newRuleAction,
      kind: newRuleKind,
      ops:
        newRuleKind === 'shell-verb' || newRuleKind === 'shell-regex'
          ? ['exec']
          : newRuleKind === 'tool-name'
            ? ['tool']
            : ['create', 'edit', 'write'],
      paths: newRuleKind === 'path-write' ? [newRuleTarget.trim()] : [],
      exemptPaths:
        newRuleKind === 'path-write' && newRuleExempt.trim() ? [newRuleExempt.trim()] : [],
      verbs: newRuleKind === 'shell-verb' ? [newRuleTarget.trim()] : [],
      pattern:
        newRuleKind === 'shell-regex' || newRuleKind === 'text-pattern'
          ? newRuleTarget.trim()
          : null,
      exemptIf:
        (newRuleKind === 'shell-verb' || newRuleKind === 'shell-regex') && newRuleExempt.trim()
          ? [newRuleExempt.trim()]
          : [],
      toolNames: newRuleKind === 'tool-name' ? [newRuleTarget.trim()] : [],
      message:
        newRuleMessage.trim() ||
        `Action matched global rule '${newRuleName.trim()}' and requires attention.`
    }
    void persist({
      ...policy,
      customRules: [...policy.customRules, rule]
    })
    setNewRuleName('')
    setNewRuleTarget('')
    setNewRuleExempt('')
    setNewRuleMessage('')
    setShowRuleForm(false)
  }

  const runSimulation = async (waitForApproval: boolean): Promise<void> => {
    const api = getAgentPolicyApi()
    if (!api || !simTarget.trim()) return
    setSimBusy(true)
    try {
      const req = {
        projectId: null,
        workspaceId: null,
        sessionId: 'settings-simulator',
        agentId: 'simulator',
        toolName: simMode === 'exec' ? 'Bash' : 'Write',
        op: simMode === 'exec' ? ('exec' as const) : ('create' as const),
        path: simMode === 'write' ? simTarget.trim() : null,
        shellCommand: simMode === 'exec' ? simTarget.trim() : null,
        content: null,
        cwd: null,
        waitForApproval,
        reason: waitForApproval ? 'Triggered from Harpia Policy Simulator' : null
      }
      const res = waitForApproval ? await api.request(req) : await api.evaluate(req)
      setSimResult(res)
      void loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSimBusy(false)
    }
  }

  const { coreRules, optionalRules, activeAskCount, activeDenyCount } = useMemo(() => {
    const builtins = policy?.builtinRules ?? []
    const core = builtins.filter((r) => !OPTIONAL_RULE_IDS.has(r.id))
    const optional = builtins.filter((r) => OPTIONAL_RULE_IDS.has(r.id))
    const allEnabled = [...builtins, ...(policy?.customRules ?? [])].filter((r) => r.enabled)
    return {
      coreRules: core,
      optionalRules: optional,
      activeAskCount: allEnabled.filter((r) => r.action === 'ask').length,
      activeDenyCount: allEnabled.filter((r) => r.action === 'deny').length
    }
  }, [policy])

  if (!policy) {
    if (error) {
      return (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
          <div className="flex items-center justify-between gap-3">
            <span>Failed to load Agent Policy Gate: {error}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadAll()}>
              Retry
            </Button>
          </div>
        </div>
      )
    }
    return (
      <div className="space-y-4">
        <div className="h-[74px] animate-pulse rounded-xl border border-border bg-card/40" />
        <div className="h-44 animate-pulse rounded-xl border border-border bg-card/40" />
        <div className="h-36 animate-pulse rounded-xl border border-border bg-card/40" />
      </div>
    )
  }

  const optionalEnabledCount = optionalRules.filter((r) => r.enabled).length

  return (
    <div className="space-y-7">
      {error ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
          <span>{error}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
            className="rounded p-0.5 hover:bg-destructive/15"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* Master Posture Header Card */}
      <div className="rounded-xl border border-border bg-card/50 px-5 py-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3.5">
            <div
              className={cn(
                'flex size-10 shrink-0 items-center justify-center rounded-lg border',
                policy.enabled
                  ? 'border-[#D9531E]/35 bg-[#D9531E]/12 text-[#D9531E]'
                  : 'border-border bg-muted/40 text-muted-foreground'
              )}
            >
              {policy.enabled ? (
                <ShieldCheck className="size-5" />
              ) : (
                <ShieldOff className="size-5" />
              )}
            </div>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-foreground">
                  {policy.enabled ? 'Policy Gate Active' : 'Policy Gate Paused'}
                </span>
                <SettingsBadge tone={broker?.running ? 'accent' : 'muted'}>
                  {broker?.running ? 'Broker Active' : 'Broker Standby'}
                </SettingsBadge>
                {policy.osSandboxEnforceDenyPaths && broker?.sandboxAvailable ? (
                  <SettingsBadge tone="accent">OS Lock ({broker.sandboxEngine})</SettingsBadge>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {policy.enabled
                  ? `${activeAskCount} modal rules, ${activeDenyCount} hard blocks, and ${policy.customRules.length} custom or trusted rules active.`
                  : 'Turn on to gate unsolicited Markdown writes, git push, hook bypasses, and protected paths across every agent.'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Switch
              checked={policy.enabled}
              disabled={saving}
              aria-label="Enable Agent Policy Gate"
              onCheckedChange={() => void persist({ ...policy, enabled: !policy.enabled })}
            />
          </div>
        </div>
      </div>

      {/* Group 1: Core Protection & Agility */}
      <SettingsGroup
        title="Protection & Agility"
        description="Gate critical risks by default while keeping normal builds, tests, and local workflows fast."
      >
        <SettingsSwitchRow
          label="Gate Self-Protection"
          description="Hard-deny AI edits to policy files, git hooks, baselines, snapshots, and vendored trust-kit directories."
          checked={policy.selfProtectionEnabled}
          disabled={saving}
          onChange={() =>
            void persist({ ...policy, selfProtectionEnabled: !policy.selfProtectionEnabled })
          }
        />
        <SettingsSwitchRow
          label="Secret Shield Integration"
          description="Block agent reads and shell access to .env files, private keys, SSH credentials, and cloud token files."
          checked={policy.secretShieldEnabled}
          disabled={saving}
          onChange={() =>
            void persist({ ...policy, secretShieldEnabled: !policy.secretShieldEnabled })
          }
        />
        <SettingsSwitchRow
          label="Auto-Inject Agent Hooks"
          description="Automatically attach Harpia's managed PreToolUse hook when launching supported agents (Claude Code)."
          checked={policy.autoInjectHooks}
          disabled={saving}
          onChange={() =>
            void persist({ ...policy, autoInjectHooks: !policy.autoInjectHooks })
          }
        />
        <SettingsSwitchRow
          label="Post-Write FileWatcher"
          description="Watch active workspaces on disk and raise an alert if an unhooked agent edits a protected or unapproved Markdown file."
          checked={policy.postWriteMonitorEnabled}
          disabled={saving}
          onChange={() =>
            void persist({
              ...policy,
              postWriteMonitorEnabled: !policy.postWriteMonitorEnabled
            })
          }
        />
        <SettingsRow
          label="OS Sandbox Read-Only Lock"
          labelAccessory={
            <SettingsBadge tone="muted">
              {broker?.sandboxAvailable ? `Opt-in · ${broker.sandboxEngine}` : 'Unavailable'}
            </SettingsBadge>
          }
          description={
            broker?.sandboxAvailable
              ? 'Off by default for maximum dev agility. When enabled, mounts only self-protection files and project Deny paths read-only while keeping your workspace writable.'
              : 'Kernel read-only sandbox was not detected on this host; hooks and FileWatcher remain active.'
          }
          control={
            <Switch
              checked={policy.osSandboxEnforceDenyPaths}
              disabled={saving}
              aria-label="OS Sandbox Read-Only Lock"
              onCheckedChange={() =>
                void persist({
                  ...policy,
                  osSandboxEnforceDenyPaths: !policy.osSandboxEnforceDenyPaths
                })
              }
            />
          }
        />
        <SettingsGroupDisclosure
          label="Broker & timeout"
          description={`${Math.round(policy.approvalTimeoutSecs / 60)} min timeout · ${broker?.running ? 'loopback active' : 'standby'}`}
        >
          <SettingsRow
            label="Approval Modal Timeout"
            description="How long Harpia waits for your decision before failing closed."
            control={
              <SettingsSegmentedControl
                ariaLabel="Approval timeout"
                value={String(policy.approvalTimeoutSecs)}
                options={[
                  { value: '60', label: '1 min' },
                  { value: '180', label: '3 min' },
                  { value: '300', label: '5 min' }
                ]}
                onChange={(val) =>
                  void persist({ ...policy, approvalTimeoutSecs: Number(val) || 180 })
                }
              />
            }
          />
          <SettingsRow
            label="Local Policy Broker"
            description={
              broker?.running
                ? `Loopback listener (${broker.url}) with per-session bearer token authentication.`
                : 'Starts automatically when running Desktop or harpia serve.'
            }
            control={
              <SettingsBadge tone={broker?.running ? 'accent' : 'muted'}>
                {broker?.running ? 'Active' : 'Standby'}
              </SettingsBadge>
            }
          />
        </SettingsGroupDisclosure>
      </SettingsGroup>

      {/* Group 2: Markdown & Scratch Paths */}
      <SettingsGroup
        title="Markdown & Scratch Paths"
        description="Agents can write plans and scratch notes freely in temp folders while unsolicited repository Markdown files open the approval modal."
      >
        <div data-settings-row="" className="space-y-2.5 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium text-foreground">Allowed Temp & Plan Folders</p>
              <p className="text-xs text-muted-foreground">
                Always writable by agents across all projects without prompting.
              </p>
            </div>
            <SettingsBadge tone="muted">{policy.allowedTempPlanPaths.length}</SettingsBadge>
          </div>
          <PolicyPathChipEditor
            items={policy.allowedTempPlanPaths}
            placeholder=".harpia/plans/** or /tmp/**"
            onAdd={(val) =>
              void persist({
                ...policy,
                allowedTempPlanPaths: [...policy.allowedTempPlanPaths, val]
              })
            }
            onRemove={(val) =>
              void persist({
                ...policy,
                allowedTempPlanPaths: policy.allowedTempPlanPaths.filter((p) => p !== val)
              })
            }
          />
        </div>

        <div data-settings-row="" className="space-y-2.5 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium text-foreground">Default Allowed Repo Docs</p>
              <p className="text-xs text-muted-foreground">
                Repository Markdown files allowed globally. Add project-specific folders like docs/** in Project Settings.
              </p>
            </div>
            <SettingsBadge tone="muted">{policy.defaultAllowedMarkdownPaths.length}</SettingsBadge>
          </div>
          <PolicyPathChipEditor
            items={policy.defaultAllowedMarkdownPaths}
            placeholder="README.md, CHANGELOG.md, BACKLOG.md"
            suggestions={['README.md', 'CHANGELOG.md', 'BACKLOG.md', 'CONTRIBUTING.md']}
            onAdd={(val) =>
              void persist({
                ...policy,
                defaultAllowedMarkdownPaths: [...policy.defaultAllowedMarkdownPaths, val]
              })
            }
            onRemove={(val) =>
              void persist({
                ...policy,
                defaultAllowedMarkdownPaths: policy.defaultAllowedMarkdownPaths.filter(
                  (p) => p !== val
                )
              })
            }
          />
        </div>
      </SettingsGroup>

      {/* Group 3: Built-in Trust Pyramid Rules */}
      <SettingsGroup
        title="Built-in Trust Pyramid Rules"
        description="Choose whether each rule allows silently, prompts with the Harpia modal (Ask), or hard-blocks (Deny)."
      >
        {coreRules.map((rule) => (
          <RuleRow
            key={rule.id}
            rule={rule}
            disabled={saving}
            onUpdate={(patch) => updateBuiltinRule(rule.id, patch)}
          />
        ))}
        {optionalRules.length > 0 ? (
          <SettingsGroupDisclosure
            label="Optional workflow rules"
            description={`${optionalEnabledCount} of ${optionalRules.length} enabled (off by default for agility)`}
            flush
          >
            {optionalRules.map((rule) => (
              <RuleRow
                key={rule.id}
                rule={rule}
                disabled={saving}
                onUpdate={(patch) => updateBuiltinRule(rule.id, patch)}
              />
            ))}
          </SettingsGroupDisclosure>
        ) : null}
      </SettingsGroup>

      {/* Group 4: Custom & Learned Rules */}
      <SettingsGroup
        title="Custom & Trusted Rules"
        description="Global rules you create and permanent Always allow approvals saved from the permission modal."
        action={
          <Button
            type="button"
            variant={showRuleForm ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => {
              setShowRuleForm((v) => !v)
              setRuleFormError(null)
            }}
          >
            {showRuleForm ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
            {showRuleForm ? 'Cancel' : 'Add rule'}
          </Button>
        }
      >
        {policy.customRules.length === 0 && !showRuleForm ? (
          <div data-settings-row="" className="py-4 text-xs text-muted-foreground">
            No custom or permanent Always allow rules yet. When you click Always allow in a permission modal, the rule appears here so you can revoke it anytime.
          </div>
        ) : null}

        {policy.customRules.map((rule) => (
          <div
            key={rule.id}
            data-settings-row=""
            className="flex items-center justify-between gap-3 py-3"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-foreground">{rule.name}</span>
                <PolicyActionBadge action={rule.action} />
                <SettingsBadge tone="muted">{formatRuleKindLabel(rule.kind)}</SettingsBadge>
              </div>
              <p className="truncate font-mono text-2xs text-muted-foreground">
                {formatRuleTargetSummary(rule)}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove ${rule.name}`}
              onClick={() =>
                void persist({
                  ...policy,
                  customRules: policy.customRules.filter((r) => r.id !== rule.id)
                })
              }
            >
              <Trash2 className="size-3.5 text-muted-foreground" />
            </Button>
          </div>
        ))}

        {showRuleForm ? (
          <div data-settings-row="" className="space-y-3 py-3.5">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Input
                value={newRuleName}
                onChange={(e) => {
                  setNewRuleName(e.target.value)
                  if (ruleFormError) setRuleFormError(null)
                }}
                placeholder="Rule name (e.g. Gate Terraform apply)"
                className="h-8 text-xs"
              />
              <div className="grid grid-cols-2 gap-2">
                <PolicyRuleKindSelect value={newRuleKind} onChange={setNewRuleKind} />
                <PolicyActionSelect value={newRuleAction} onChange={setNewRuleAction} />
              </div>
              <Input
                value={newRuleTarget}
                onChange={(e) => {
                  setNewRuleTarget(e.target.value)
                  if (ruleFormError) setRuleFormError(null)
                }}
                placeholder={
                  newRuleKind === 'path-write'
                    ? 'Glob pattern (e.g. **/Dockerfile*)'
                    : newRuleKind === 'shell-verb'
                      ? 'Command verb (e.g. tofu apply)'
                      : 'Regex or tool name'
                }
                className="h-8 font-mono text-xs"
              />
              <Input
                value={newRuleExempt}
                onChange={(e) => setNewRuleExempt(e.target.value)}
                placeholder="Optional exempt path or wrapper regex"
                className="h-8 font-mono text-xs"
              />
              <Input
                value={newRuleMessage}
                onChange={(e) => setNewRuleMessage(e.target.value)}
                placeholder="Actionable guidance shown to the AI when blocked"
                className="h-8 text-xs sm:col-span-2"
              />
            </div>
            {ruleFormError ? <p className="text-2xs text-destructive">{ruleFormError}</p> : null}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowRuleForm(false)
                  setRuleFormError(null)
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saving}
                className="bg-[#D9531E] text-white hover:bg-[#c04818]"
                onClick={handleAddCustomRule}
              >
                <Plus className="size-3.5" />
                Save Global Rule
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsGroup>

      {/* Group 5: Policy Simulator */}
      <SettingsGroup
        title="Policy Simulator"
        description="Check any file path or shell command against your active rules, or trigger a live approval modal."
      >
        <PolicySimulatorBar
          ariaLabel="Simulation operation"
          mode={simMode}
          target={simTarget}
          busy={simBusy}
          result={simResult}
          onModeChange={(v) => {
            setSimMode(v)
            setSimTarget(v === 'exec' ? 'git push origin main' : 'SUMMARY.md')
            setSimResult(null)
          }}
          onTargetChange={setSimTarget}
          onRun={(waitForApproval) => void runSimulation(waitForApproval)}
        />
      </SettingsGroup>

      {/* Group 6: Agent Hook Integration */}
      <SettingsGroup
        title="Agent Hook Integration"
        description="Harpia injects HARPIA_POLICY_URL and HARPIA_POLICY_TOKEN into every launched agent. Install hooks once for CLIs that do not support auto-injection."
      >
        <div className="space-y-3 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <SettingsSegmentedControl
              ariaLabel="Target agent CLI"
              value={selectedAgent}
              options={[...HOOK_AGENT_OPTIONS]}
              onChange={setSelectedAgent}
            />
            <div className="flex items-center gap-2">
              {selectedAgent !== 'generic' ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={installingHook}
                  className="h-8 bg-[#D9531E] text-white hover:bg-[#c04818]"
                  onClick={() => {
                    const api = getAgentPolicyApi()
                    if (!api) return
                    setInstallingHook(true)
                    setHookInstallStatus(null)
                    void api
                      .installHook(selectedAgent)
                      .then((res) => {
                        setHookInstallStatus(res.message)
                      })
                      .catch((err) => {
                        setError(err instanceof Error ? err.message : String(err))
                      })
                      .finally(() => setInstallingHook(false))
                  }}
                >
                  <Download className="size-3.5" />
                  {installingHook
                    ? 'Installing...'
                    : `Install for ${HOOK_AGENT_OPTIONS.find((o) => o.value === selectedAgent)?.label ?? selectedAgent}`}
                </Button>
              ) : null}
              {hookSnippet ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8"
                  onClick={() => {
                    void navigator.clipboard?.writeText(hookSnippet.snippet)
                    setCopiedSnippet(true)
                    setTimeout(() => setCopiedSnippet(false), 1500)
                  }}
                >
                  {copiedSnippet ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  {copiedSnippet ? 'Copied' : 'Copy'}
                </Button>
              ) : null}
            </div>
          </div>

          {hookInstallStatus ? (
            <div className="flex items-center gap-2 rounded-lg border border-status-success/30 bg-status-success/8 px-3 py-2 text-xs text-foreground">
              <Check className="size-3.5 shrink-0 text-status-success" />
              <span>{hookInstallStatus}</span>
            </div>
          ) : null}

          {hookSnippet ? (
            <div className="space-y-1.5">
              <p className="font-mono text-2xs text-muted-foreground">
                {hookSnippet.configPathHint}
              </p>
              <pre className="scrollbar-sleek max-h-44 overflow-auto rounded-lg border border-border/70 bg-background/80 p-3 font-mono text-2xs leading-relaxed text-foreground">
                {hookSnippet.snippet}
              </pre>
            </div>
          ) : null}
        </div>
      </SettingsGroup>

      {/* Group 7: Active Grants & Recent Audit */}
      <SettingsGroup
        title="Session Grants & Audit Log"
        description="Temporary permissions approved during active sessions and recent policy gate evaluations."
        action={
          <div className="flex items-center gap-2">
            <SettingsSegmentedControl
              ariaLabel="Activity view"
              value={activityTab}
              options={[
                { value: 'grants', label: `Grants (${grants.length})` },
                { value: 'audit', label: `Audit (${audit.length})` }
              ]}
              onChange={setActivityTab}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Refresh grants and audit"
              disabled={refreshing}
              onClick={() => void loadAll(true)}
            >
              <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
            </Button>
          </div>
        }
      >
        {activityTab === 'grants' ? (
          grants.length === 0 ? (
            <div data-settings-row="" className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
              <KeyRound className="size-3.5 shrink-0" />
              <span>No active temporary session grants.</span>
            </div>
          ) : (
            grants.map((g) => (
              <div
                key={g.id}
                data-settings-row=""
                className="flex items-center justify-between gap-3 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="truncate font-mono text-xs text-foreground">{g.target}</p>
                  <p className="text-2xs text-muted-foreground">
                    {g.scope} · <span className="font-mono">{g.ruleId}</span>
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 shrink-0 text-xs"
                  onClick={() => {
                    const api = getAgentPolicyApi()
                    if (!api) return
                    void api.revokeGrant(g.id).then(() => loadAll())
                  }}
                >
                  Revoke
                </Button>
              </div>
            ))
          )
        ) : audit.length === 0 ? (
          <div data-settings-row="" className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
            <History className="size-3.5 shrink-0" />
            <span>No policy gate decisions recorded yet.</span>
          </div>
        ) : (
          <div className="max-h-64 divide-y divide-border overflow-y-auto">
            {audit.map((entry) => {
              const badgeAction =
                entry.decision === 'allow'
                  ? 'allow'
                  : entry.decision === 'ask'
                    ? 'ask'
                    : 'deny'
              return (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-3 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <PolicyActionBadge action={badgeAction} className="shrink-0" />
                    <span className="truncate font-mono text-2xs text-foreground">
                      {entry.target}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                    {entry.agentId}
                    {entry.ruleId ? ` · ${entry.ruleId}` : ''}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </SettingsGroup>
    </div>
  )
}
