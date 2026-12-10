import { useState } from 'react'
import { Play, Plus, Shield, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import type {
  PolicyAction,
  PolicyEvalDecision,
  PolicyRule,
  PolicyRuleKind
} from '@harpia/protocol'
import { cn } from '@/lib/class-names'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SettingsSegmentedControl } from '../form-controls/SettingsFormControls'

export const POLICY_ACTION_OPTIONS: Array<{ value: PolicyAction; label: string }> = [
  { value: 'allow', label: 'Allow' },
  { value: 'ask', label: 'Ask' },
  { value: 'deny', label: 'Deny' }
]

const KIND_LABELS: Record<PolicyRuleKind, string> = {
  'path-write': 'Path glob',
  'shell-verb': 'Shell verb',
  'shell-regex': 'Shell regex',
  'tool-name': 'Tool name',
  'text-pattern': 'Text pattern'
}

export function formatRuleKindLabel(kind: PolicyRuleKind): string {
  return KIND_LABELS[kind] ?? kind
}

export function formatRuleTargetSummary(rule: PolicyRule): string {
  const target =
    rule.paths.join(', ') ||
    rule.verbs.join(', ') ||
    rule.pattern ||
    rule.toolNames.join(', ') ||
    '*'
  if (rule.exemptIf.length > 0) {
    return `${target}  (exempt: ${rule.exemptIf.join(', ')})`
  }
  if (rule.exemptPaths.length > 0) {
    return `${target}  (exempt: ${rule.exemptPaths.join(', ')})`
  }
  return target
}

export function PolicyActionBadge({
  action,
  className
}: {
  action: PolicyAction | 'allow' | 'ask' | 'deny'
  className?: string
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize leading-none',
        action === 'allow' &&
          'border-status-success/30 bg-status-success/10 text-status-success',
        action === 'ask' && 'border-[#D9531E]/40 bg-[#D9531E]/12 text-[#D9531E]',
        action === 'deny' && 'border-destructive/40 bg-destructive/12 text-destructive',
        className
      )}
    >
      {action}
    </span>
  )
}

export function PolicyPathChipEditor({
  items,
  placeholder,
  suggestions,
  emptyLabel = 'None configured',
  onAdd,
  onRemove
}: {
  items: string[]
  placeholder: string
  suggestions?: readonly string[]
  emptyLabel?: string
  onAdd: (value: string) => void
  onRemove: (value: string) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const [validationError, setValidationError] = useState<string | null>(null)

  const submit = (): void => {
    const clean = draft.trim()
    if (!clean) {
      setValidationError('Enter a file path or glob pattern first.')
      return
    }
    if (items.includes(clean)) {
      setValidationError(`"${clean}" is already listed.`)
      return
    }
    setValidationError(null)
    onAdd(clean)
    setDraft('')
  }

  const unusedSuggestions = (suggestions ?? []).filter((s) => !items.includes(s))

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap gap-1.5">
        {items.length === 0 ? (
          <span className="text-xs text-muted-foreground">{emptyLabel}</span>
        ) : (
          items.map((item) => (
            <span
              key={item}
              className="group inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/80 py-1 pl-2.5 pr-1.5 font-mono text-2xs text-foreground transition-colors hover:border-border"
            >
              <span>{item}</span>
              <button
                type="button"
                aria-label={`Remove ${item}`}
                onClick={() => onRemove(item)}
                className="rounded p-0.5 text-muted-foreground/70 outline-none transition-colors hover:bg-muted hover:text-destructive focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              >
                <X className="size-3" />
              </button>
            </span>
          ))
        )}
      </div>

      <div className="flex items-center gap-2">
        <Input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value)
            if (validationError) setValidationError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              submit()
            }
          }}
          placeholder={placeholder}
          aria-invalid={validationError ? true : undefined}
          className="h-8 font-mono text-xs"
        />
        <Button type="button" variant="outline" size="sm" className="h-8 shrink-0" onClick={submit}>
          <Plus className="size-3.5" />
          Add
        </Button>
      </div>

      {validationError ? (
        <p className="text-2xs text-destructive">{validationError}</p>
      ) : null}

      {unusedSuggestions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-3xs text-muted-foreground">Quick add:</span>
          {unusedSuggestions.map((item) => (
            <button
              key={item}
              type="button"
              onClick={() => onAdd(item)}
              className="inline-flex items-center gap-1 rounded-md border border-dashed border-border/70 px-2 py-0.5 font-mono text-3xs text-muted-foreground outline-none transition-colors hover:border-foreground/30 hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              <Plus className="size-2.5" />
              {item}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function PolicyRuleKindSelect({
  value,
  onChange,
  includeTextPattern = true
}: {
  value: PolicyRuleKind
  onChange: (value: PolicyRuleKind) => void
  includeTextPattern?: boolean
}): React.JSX.Element {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as PolicyRuleKind)}>
      <SelectTrigger size="sm" density="compact" className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="path-write">Path Write (glob)</SelectItem>
        <SelectItem value="shell-verb">Shell Verb</SelectItem>
        <SelectItem value="shell-regex">Shell Regex</SelectItem>
        <SelectItem value="tool-name">Tool Name</SelectItem>
        {includeTextPattern ? <SelectItem value="text-pattern">Written Text Pattern</SelectItem> : null}
      </SelectContent>
    </Select>
  )
}

export function PolicyActionSelect({
  value,
  onChange,
  includeAllow = true
}: {
  value: PolicyAction
  onChange: (value: PolicyAction) => void
  includeAllow?: boolean
}): React.JSX.Element {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as PolicyAction)}>
      <SelectTrigger size="sm" density="compact" className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="ask">Ask (Modal)</SelectItem>
        <SelectItem value="deny">Deny (Block)</SelectItem>
        {includeAllow ? <SelectItem value="allow">Allow (Trust)</SelectItem> : null}
      </SelectContent>
    </Select>
  )
}

export function PolicySimulatorBar({
  ariaLabel,
  mode,
  target,
  busy,
  result,
  onModeChange,
  onTargetChange,
  onRun
}: {
  ariaLabel: string
  mode: 'write' | 'exec'
  target: string
  busy: boolean
  result: PolicyEvalDecision | null
  onModeChange: (next: 'write' | 'exec') => void
  onTargetChange: (next: string) => void
  onRun: (waitForApproval: boolean) => void
}): React.JSX.Element {
  const verdictTone = result
    ? result.decision === 'allow'
      ? 'allow'
      : result.decision === 'ask'
        ? 'ask'
        : 'deny'
    : null

  return (
    <div className="space-y-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <SettingsSegmentedControl
          ariaLabel={ariaLabel}
          value={mode}
          options={[
            { value: 'write', label: 'File write' },
            { value: 'exec', label: 'Shell command' }
          ]}
          onChange={onModeChange}
        />
        <Input
          value={target}
          onChange={(e) => onTargetChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !busy && target.trim()) {
              e.preventDefault()
              onRun(false)
            }
          }}
          placeholder={mode === 'exec' ? 'git push origin main' : 'SUMMARY.md'}
          className="h-8 min-w-44 flex-1 font-mono text-xs"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8"
          disabled={busy || !target.trim()}
          onClick={() => onRun(false)}
        >
          <Play className="size-3.5" />
          Check
        </Button>
        <Button
          type="button"
          size="sm"
          className="h-8 bg-[#D9531E] text-white hover:bg-[#c04818]"
          disabled={busy || !target.trim()}
          onClick={() => onRun(true)}
        >
          <ShieldAlert className="size-3.5" />
          Test Modal
        </Button>
      </div>

      {result && verdictTone ? (
        <div
          className={cn(
            'flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs',
            verdictTone === 'allow' && 'border-status-success/30 bg-status-success/5',
            verdictTone === 'ask' && 'border-[#D9531E]/35 bg-[#D9531E]/6',
            verdictTone === 'deny' && 'border-destructive/35 bg-destructive/6'
          )}
        >
          {verdictTone === 'allow' ? (
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-status-success" />
          ) : verdictTone === 'ask' ? (
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[#D9531E]" />
          ) : (
            <Shield className="mt-0.5 size-4 shrink-0 text-destructive" />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <PolicyActionBadge action={verdictTone} />
              {result.ruleId ? (
                <span className="font-mono text-2xs text-muted-foreground">{result.ruleId}</span>
              ) : null}
            </div>
            <p className="leading-relaxed text-muted-foreground">{result.message}</p>
          </div>
        </div>
      ) : null}
    </div>
  )
}
