import { useCallback, useEffect, useState } from 'react'
import {
  CheckCircle2,
  Download,
  FileCheck2,
  GitBranch,
  Plus,
  ShieldCheck,
  ShieldOff,
  Trash2,
  X
} from 'lucide-react'
import type {
  PolicyAction,
  PolicyEvalDecision,
  PolicyRule,
  PolicyRuleKind,
  ProjectAgentPolicy,
  ProjectProtectedPathRule,
  RepoTrustStatus
} from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { SettingsGroup } from '../../section-layout/SettingsGroup'
import { SettingsBadge, SettingsSwitchRow } from '../../form-controls/SettingsFormControls'
import { getAgentPolicyApi } from '../../agent-policy/agent-policy-api'
import {
  formatRuleKindLabel,
  formatRuleTargetSummary,
  PolicyActionBadge,
  PolicyActionSelect,
  PolicyPathChipEditor,
  PolicyRuleKindSelect,
  PolicySimulatorBar
} from '../../agent-policy/PolicySharedControls'

type ProjectAgentPolicySectionProps = {
  projectId: string
  projectName: string
}

export function ProjectAgentPolicySection({
  projectId,
  projectName
}: ProjectAgentPolicySectionProps): React.JSX.Element {
  const [policy, setPolicy] = useState<ProjectAgentPolicy | null>(null)
  const [trustStatus, setTrustStatus] = useState<RepoTrustStatus | null>(null)
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [showProtectedForm, setShowProtectedForm] = useState(false)
  const [protPath, setProtPath] = useState('')
  const [protAction, setProtAction] = useState<PolicyAction>('ask')
  const [protReason, setProtReason] = useState('')
  const [protFormError, setProtFormError] = useState<string | null>(null)

  const [showRuleForm, setShowRuleForm] = useState(false)
  const [ruleName, setRuleName] = useState('')
  const [ruleKind, setRuleKind] = useState<PolicyRuleKind>('shell-verb')
  const [ruleAction, setRuleAction] = useState<PolicyAction>('ask')
  const [ruleTarget, setRuleTarget] = useState('')
  const [ruleExempt, setRuleExempt] = useState('')
  const [ruleMessage, setRuleMessage] = useState('')
  const [ruleFormError, setRuleFormError] = useState<string | null>(null)

  const [simMode, setSimMode] = useState<'write' | 'exec'>('write')
  const [simTarget, setSimTarget] = useState('SUMMARY.md')
  const [simResult, setSimResult] = useState<PolicyEvalDecision | null>(null)
  const [simBusy, setSimBusy] = useState(false)

  const loadAll = useCallback(async () => {
    const api = getAgentPolicyApi()
    if (!api) return
    try {
      const [pol, status] = await Promise.all([
        api.getProject(projectId),
        api.inspectRepoTrust(projectId).catch(() => null)
      ])
      setPolicy(pol)
      setTrustStatus(status)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [projectId])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const persist = async (next: ProjectAgentPolicy): Promise<void> => {
    const api = getAgentPolicyApi()
    if (!api) return
    setSaving(true)
    setError(null)
    try {
      const saved = await api.setProject(next)
      setPolicy(saved)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleImportRepoPolicy = async (): Promise<void> => {
    const api = getAgentPolicyApi()
    if (!api) return
    setImporting(true)
    setError(null)
    try {
      const updated = await api.importRepoPolicy(projectId)
      setPolicy(updated)
      const status = await api.inspectRepoTrust(projectId).catch(() => null)
      setTrustStatus(status)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  const handleAddProtectedPath = (): void => {
    if (!policy) return
    if (!protPath.trim()) {
      setProtFormError('Enter a file path or glob pattern.')
      return
    }
    setProtFormError(null)
    const item: ProjectProtectedPathRule = {
      id: `pp-${Date.now()}`,
      pattern: protPath.trim(),
      action: protAction,
      reason: protReason.trim()
    }
    void persist({
      ...policy,
      protectedPaths: [...policy.protectedPaths, item]
    })
    setProtPath('')
    setProtReason('')
    setShowProtectedForm(false)
  }

  const handleAddProjectRule = (): void => {
    if (!policy) return
    if (!ruleName.trim() || !ruleTarget.trim()) {
      setRuleFormError('Rule name and pattern/target are required.')
      return
    }
    setRuleFormError(null)
    const slug = ruleName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
    const rule: PolicyRule = {
      id: `proj:${slug || Date.now()}`,
      name: ruleName.trim(),
      description: `Project rule for ${projectName}`,
      enabled: true,
      critical: ruleAction === 'deny',
      action: ruleAction,
      kind: ruleKind,
      ops:
        ruleKind === 'shell-verb' || ruleKind === 'shell-regex'
          ? ['exec']
          : ruleKind === 'tool-name'
            ? ['tool']
            : ['create', 'edit', 'write'],
      paths: ruleKind === 'path-write' ? [ruleTarget.trim()] : [],
      exemptPaths: ruleKind === 'path-write' && ruleExempt.trim() ? [ruleExempt.trim()] : [],
      verbs: ruleKind === 'shell-verb' ? [ruleTarget.trim()] : [],
      pattern:
        ruleKind === 'shell-regex' || ruleKind === 'text-pattern' ? ruleTarget.trim() : null,
      exemptIf:
        (ruleKind === 'shell-verb' || ruleKind === 'shell-regex') && ruleExempt.trim()
          ? [ruleExempt.trim()]
          : [],
      toolNames: ruleKind === 'tool-name' ? [ruleTarget.trim()] : [],
      message:
        ruleMessage.trim() ||
        `Blocked by project rule '${ruleName.trim()}' in ${projectName}.`
    }
    void persist({
      ...policy,
      customRules: [...policy.customRules, rule]
    })
    setRuleName('')
    setRuleTarget('')
    setRuleExempt('')
    setRuleMessage('')
    setShowRuleForm(false)
  }

  const runSimulation = async (waitForApproval: boolean): Promise<void> => {
    const api = getAgentPolicyApi()
    if (!api || !simTarget.trim()) return
    setSimBusy(true)
    try {
      const req = {
        projectId,
        workspaceId: null,
        sessionId: `sim-${projectId}`,
        agentId: 'simulator',
        toolName: simMode === 'exec' ? 'Bash' : 'Write',
        op: simMode === 'exec' ? ('exec' as const) : ('create' as const),
        path: simMode === 'write' ? simTarget.trim() : null,
        shellCommand: simMode === 'exec' ? simTarget.trim() : null,
        content: null,
        cwd: null,
        waitForApproval,
        reason: waitForApproval ? `Project policy test for ${projectName}` : null
      }
      const res = waitForApproval ? await api.request(req) : await api.evaluate(req)
      setSimResult(res)
      if (waitForApproval && res.allowed) {
        void loadAll()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSimBusy(false)
    }
  }

  if (!policy) {
    if (error) {
      return (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
          <div className="flex items-center justify-between gap-3">
            <span>Failed to load project policy: {error}</span>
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
        <div className="h-40 animate-pulse rounded-xl border border-border bg-card/40" />
      </div>
    )
  }

  const hasTrustSignals = Boolean(
    trustStatus &&
      (trustStatus.kitDir ||
        trustStatus.hooksWired ||
        trustStatus.hasTrustRulesDoc ||
        trustStatus.gates.length > 0 ||
        trustStatus.repoPolicyFile)
  )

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

      {/* Project Policy Header Card */}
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
                  {projectName} Policy Gate
                </span>
                <SettingsBadge tone={policy.inheritGlobal ? 'accent' : 'muted'}>
                  {policy.inheritGlobal ? 'Inherits Global' : 'Project Only'}
                </SettingsBadge>
              </div>
              <p className="text-xs text-muted-foreground">
                {policy.allowedMarkdownPaths.length} allowed docs · {policy.protectedPaths.length}{' '}
                protected paths · {policy.customRules.length} project rules.
              </p>
            </div>
          </div>
          <Switch
            checked={policy.enabled}
            disabled={saving}
            aria-label={`Enable Agent Policy Gate for ${projectName}`}
            onCheckedChange={() => void persist({ ...policy, enabled: !policy.enabled })}
          />
        </div>
      </div>

      {/* Repository Trust Pyramid Posture */}
      {trustStatus ? (
        <SettingsGroup
          title="Trust Pyramid Repository Posture"
          description="Live inspection of vendored trust-kit gates, git hooks, baselines, and repo-level policy files."
        >
          <div className="space-y-3 py-3.5 text-xs">
            {hasTrustSignals ? (
              <div className="flex flex-wrap items-center gap-2">
                {trustStatus.kitDir ? (
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-status-success/30 bg-status-success/8 px-2.5 py-1 text-2xs font-medium text-foreground">
                    <CheckCircle2 className="size-3.5 text-status-success" />
                    <span className="font-mono">{trustStatus.kitDir}</span>
                    {trustStatus.kitVersion ? (
                      <span className="text-muted-foreground">({trustStatus.kitVersion})</span>
                    ) : null}
                  </span>
                ) : null}
                {trustStatus.hooksWired ? (
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background/80 px-2.5 py-1 text-2xs text-foreground">
                    <GitBranch className="size-3.5 text-[#D9531E]" />
                    <span>Hooks:</span>
                    <span className="font-mono">{trustStatus.hooksPath}</span>
                  </span>
                ) : null}
                {trustStatus.hasTrustRulesDoc ? (
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background/80 px-2.5 py-1 font-mono text-2xs text-foreground">
                    <FileCheck2 className="size-3.5 text-muted-foreground" />
                    docs/trust-rules.md
                  </span>
                ) : null}
                {trustStatus.gates.length > 0 ? (
                  <SettingsBadge tone="neutral">
                    {trustStatus.totalEnabledRules} rules · {trustStatus.totalFrozenViolations}{' '}
                    frozen
                  </SettingsBadge>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                No vendored trust-kit or repo-level policy file detected. Harpia enforces your global and project rules at runtime automatically.
              </p>
            )}

            {trustStatus.gates.length > 0 ? (
              <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-background/50">
                {trustStatus.gates.map((g) => (
                  <div
                    key={g.configFile}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-2xs"
                  >
                    <span className="truncate font-mono text-foreground">{g.configFile}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {g.adapter} · {g.enabledRuleCount} rules · {g.frozenViolationCount} frozen
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {trustStatus.repoPolicyFile ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background/70 px-3.5 py-2.5">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-medium text-foreground">
                      {trustStatus.repoPolicyFile}
                    </span>
                    <SettingsBadge tone={trustStatus.repoPolicyTrusted ? 'accent' : 'muted'}>
                      {trustStatus.repoPolicyTrusted ? 'Trusted SHA-256' : 'Needs Review'}
                    </SettingsBadge>
                  </div>
                  <p className="text-2xs text-muted-foreground">
                    {trustStatus.repoPolicyRuleCount} rules · sha256{' '}
                    <span className="font-mono">
                      {trustStatus.repoPolicySha256?.slice(0, 12) ?? 'none'}
                    </span>
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={trustStatus.repoPolicyTrusted ? 'outline' : 'default'}
                  className={
                    trustStatus.repoPolicyTrusted
                      ? undefined
                      : 'bg-[#D9531E] text-white hover:bg-[#c04818]'
                  }
                  disabled={importing}
                  onClick={() => void handleImportRepoPolicy()}
                >
                  <Download className="size-3.5" />
                  {trustStatus.repoPolicyTrusted ? 'Re-import rules' : 'Trust & Import'}
                </Button>
              </div>
            ) : null}
          </div>
        </SettingsGroup>
      ) : null}

      {/* Scope */}
      <SettingsGroup
        title="Inheritance"
        description="Global Self-Protection and Secret Shield always remain active regardless of project inheritance."
      >
        <SettingsSwitchRow
          label="Inherit Global Rules"
          description="Combine Global Trust Pyramid rules with the project allowlists and custom rules below."
          checked={policy.inheritGlobal}
          disabled={saving}
          onChange={() => void persist({ ...policy, inheritGlobal: !policy.inheritGlobal })}
        />
      </SettingsGroup>

      {/* Allowed Markdown & Plans */}
      <SettingsGroup
        title="Allowed Markdown & Plans"
        description="Files matched here can be written by agents without triggering the approval modal."
      >
        <div data-settings-row="" className="space-y-2.5 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium text-foreground">Allowed Project Markdown Paths</p>
              <p className="text-xs text-muted-foreground">
                Repository documentation folders or files agents are allowed to maintain.
              </p>
            </div>
            <SettingsBadge tone="muted">{policy.allowedMarkdownPaths.length}</SettingsBadge>
          </div>
          <PolicyPathChipEditor
            items={policy.allowedMarkdownPaths}
            placeholder="docs/** or ARCHITECTURE.md"
            suggestions={['docs/**', 'ARCHITECTURE.md', 'adr/**', 'BACKLOG.md']}
            onAdd={(val) =>
              void persist({
                ...policy,
                allowedMarkdownPaths: [...policy.allowedMarkdownPaths, val]
              })
            }
            onRemove={(val) =>
              void persist({
                ...policy,
                allowedMarkdownPaths: policy.allowedMarkdownPaths.filter((p) => p !== val)
              })
            }
          />
        </div>

        <div data-settings-row="" className="space-y-2.5 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium text-foreground">Extra Temp & Plan Folders</p>
              <p className="text-xs text-muted-foreground">
                Added on top of global temp/plan paths (.harpia/plans/**, .harpia/tmp/**, /tmp/**).
              </p>
            </div>
            <SettingsBadge tone="muted">{policy.extraTempPlanPaths.length}</SettingsBadge>
          </div>
          <PolicyPathChipEditor
            items={policy.extraTempPlanPaths}
            placeholder="plans/** or .ai-scratch/**"
            suggestions={['plans/**', '.ai-scratch/**', 'tmp/**']}
            onAdd={(val) =>
              void persist({
                ...policy,
                extraTempPlanPaths: [...policy.extraTempPlanPaths, val]
              })
            }
            onRemove={(val) =>
              void persist({
                ...policy,
                extraTempPlanPaths: policy.extraTempPlanPaths.filter((p) => p !== val)
              })
            }
          />
        </div>
      </SettingsGroup>

      {/* Protected Paths */}
      <SettingsGroup
        title="Protected Paths"
        description="Gate or block agent writes to sensitive directories such as migrations, schemas, or infrastructure."
        action={
          <Button
            type="button"
            variant={showProtectedForm ? 'secondary' : 'outline'}
            size="sm"
            onClick={() => {
              setShowProtectedForm((v) => !v)
              setProtFormError(null)
            }}
          >
            {showProtectedForm ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
            {showProtectedForm ? 'Cancel' : 'Protect path'}
          </Button>
        }
      >
        {policy.protectedPaths.length === 0 && !showProtectedForm ? (
          <div data-settings-row="" className="py-4 text-xs text-muted-foreground">
            No extra protected paths configured for this project.
          </div>
        ) : null}

        {policy.protectedPaths.map((pp) => (
          <div
            key={pp.id}
            data-settings-row=""
            className="flex items-center justify-between gap-3 py-3"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs font-medium text-foreground">{pp.pattern}</span>
                <PolicyActionBadge action={pp.action} />
              </div>
              {pp.reason ? <p className="text-xs text-muted-foreground">{pp.reason}</p> : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove protected path ${pp.pattern}`}
              onClick={() =>
                void persist({
                  ...policy,
                  protectedPaths: policy.protectedPaths.filter((x) => x.id !== pp.id)
                })
              }
            >
              <Trash2 className="size-3.5 text-muted-foreground" />
            </Button>
          </div>
        ))}

        {showProtectedForm ? (
          <div data-settings-row="" className="space-y-3 py-3.5">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <Input
                value={protPath}
                onChange={(e) => {
                  setProtPath(e.target.value)
                  if (protFormError) setProtFormError(null)
                }}
                placeholder="src/database/migrations/**"
                className="h-8 font-mono text-xs sm:col-span-2"
              />
              <PolicyActionSelect
                value={protAction}
                onChange={setProtAction}
                includeAllow={false}
              />
              <Input
                value={protReason}
                onChange={(e) => setProtReason(e.target.value)}
                placeholder="Guidance shown to AI (e.g. Generate migrations with typeorm:generate)"
                className="h-8 text-xs sm:col-span-3"
              />
            </div>
            {protFormError ? <p className="text-2xs text-destructive">{protFormError}</p> : null}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowProtectedForm(false)
                  setProtFormError(null)
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saving}
                className="bg-[#D9531E] text-white hover:bg-[#c04818]"
                onClick={handleAddProtectedPath}
              >
                <Plus className="size-3.5" />
                Save Protected Path
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsGroup>

      {/* Project Command & Wrapper Rules */}
      <SettingsGroup
        title="Project Rules & Trusted Commands"
        description="Command wrappers, imported Trust Pyramid rules, and Always allow in project rules saved from approval modals."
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
            No project-specific rules yet. Add wrapper enforcement (e.g. tofu-guard.sh) or save permanent permissions from an approval modal.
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
              aria-label={`Remove rule ${rule.name}`}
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
                value={ruleName}
                onChange={(e) => {
                  setRuleName(e.target.value)
                  if (ruleFormError) setRuleFormError(null)
                }}
                placeholder="Rule name (e.g. Enforce tofu-guard)"
                className="h-8 text-xs"
              />
              <div className="grid grid-cols-2 gap-2">
                <PolicyRuleKindSelect
                  value={ruleKind}
                  onChange={setRuleKind}
                  includeTextPattern={false}
                />
                <PolicyActionSelect value={ruleAction} onChange={setRuleAction} />
              </div>
              <Input
                value={ruleTarget}
                onChange={(e) => {
                  setRuleTarget(e.target.value)
                  if (ruleFormError) setRuleFormError(null)
                }}
                placeholder="e.g. tofu apply"
                className="h-8 font-mono text-xs"
              />
              <Input
                value={ruleExempt}
                onChange={(e) => setRuleExempt(e.target.value)}
                placeholder="Exempt wrapper regex (e.g. tofu-guard\\.sh)"
                className="h-8 font-mono text-xs"
              />
              <Input
                value={ruleMessage}
                onChange={(e) => setRuleMessage(e.target.value)}
                placeholder="Actionable guidance telling the AI which wrapper to use"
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
                onClick={handleAddProjectRule}
              >
                <Plus className="size-3.5" />
                Save Project Rule
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsGroup>

      {/* Project Policy Simulator */}
      <SettingsGroup
        title="Test Project Policy"
        description="Verify how global and project rules merge for any file path or shell command."
      >
        <PolicySimulatorBar
          ariaLabel="Project simulation operation"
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
    </div>
  )
}
