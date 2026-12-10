import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  FileCode2,
  FolderGit2,
  MessageSquarePlus,
  ShieldAlert,
  Terminal,
  X
} from 'lucide-react'
import type {
  PendingPolicyApproval,
  PolicyApprovalResolution,
  PolicyViolationAlert
} from '@harpia/protocol'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { SettingsBadge } from '../form-controls/SettingsFormControls'
import { getAgentPolicyApi } from './agent-policy-api'

function formatOperationLabel(op: PendingPolicyApproval['op']): string {
  switch (op) {
    case 'create':
      return 'Create file'
    case 'edit':
      return 'Edit file'
    case 'write':
      return 'Write file'
    case 'delete':
      return 'Delete file'
    case 'exec':
      return 'Shell command'
    case 'read':
      return 'Read file'
    default:
      return 'Tool call'
  }
}

export function AgentPolicyApprovalDialog(): React.JSX.Element | null {
  const [queue, setQueue] = useState<PendingPolicyApproval[]>([])
  const [violations, setViolations] = useState<PolicyViolationAlert[]>([])
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  const [denyNote, setDenyNote] = useState('')
  const [showNoteInput, setShowNoteInput] = useState(false)
  const [copiedTarget, setCopiedTarget] = useState(false)

  useEffect(() => {
    const api = getAgentPolicyApi()
    if (!api) {
      return
    }
    let mounted = true
    void api
      .listPendingApprovals()
      .then((items) => {
        if (mounted && Array.isArray(items) && items.length > 0) {
          setQueue((prev) => {
            const seen = new Set(prev.map((item) => item.id))
            return [...prev, ...items.filter((item) => !seen.has(item.id))]
          })
        }
      })
      .catch(() => {})

    const offRequest = api.onApprovalRequested((request) => {
      setQueue((prev) =>
        prev.some((item) => item.id === request.id) ? prev : [...prev, request]
      )
    })
    const offResolved = api.onApprovalResolved(({ approvalId }) => {
      setQueue((prev) => prev.filter((item) => item.id !== approvalId))
      setSubmittingId((cur) => (cur === approvalId ? null : cur))
    })
    const offViolation = api.onViolationDetected((alert) => {
      setViolations((prev) => [alert, ...prev.filter((v) => v.id !== alert.id)].slice(0, 5))
    })

    return () => {
      mounted = false
      offRequest()
      offResolved()
      offViolation()
    }
  }, [])

  const current = queue[0]
  if (!current && violations.length === 0) {
    return null
  }

  const handleAllowViolationInProject = async (alert: PolicyViolationAlert): Promise<void> => {
    const api = getAgentPolicyApi()
    if (!api) return
    try {
      const proj = await api.getProject(alert.projectId)
      const cleanPath = alert.path.replace(/^\.\//, '')
      if (!proj.allowedMarkdownPaths.includes(cleanPath)) {
        await api.setProject({
          ...proj,
          allowedMarkdownPaths: [...proj.allowedMarkdownPaths, cleanPath]
        })
      }
      setViolations((prev) => prev.filter((v) => v.id !== alert.id))
    } catch {
      // Keep alert visible on error.
    }
  }

  const violationBanner =
    violations.length > 0 ? (
      <div className="fixed right-4 bottom-4 z-50 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2">
        {violations.map((alert) => (
          <div
            key={alert.id}
            className="rounded-xl border border-[#D9531E]/50 bg-card/95 p-3.5 text-xs text-foreground shadow-xl backdrop-blur"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-[#D9531E]">
                <AlertTriangle className="size-4 shrink-0" />
                <span>Unhooked write detected</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss alert"
                onClick={() => setViolations((prev) => prev.filter((v) => v.id !== alert.id))}
                className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
            <p className="mt-1.5 truncate font-mono text-2xs text-foreground">{alert.path}</p>
            <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">{alert.message}</p>
            <div className="mt-2.5 flex items-center justify-end gap-2">
              {alert.action === 'ask' && alert.ruleId === 'no-unsolicited-md' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-2xs"
                  onClick={() => void handleAllowViolationInProject(alert)}
                >
                  Always allow in project
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2.5 text-2xs"
                onClick={() => setViolations((prev) => prev.filter((v) => v.id !== alert.id))}
              >
                Dismiss
              </Button>
            </div>
          </div>
        ))}
      </div>
    ) : null

  if (!current) {
    return violationBanner
  }

  const isBusy = submittingId === current.id
  const isShell = current.op === 'exec'

  const handleResolve = async (resolution: PolicyApprovalResolution): Promise<void> => {
    const api = getAgentPolicyApi()
    if (isBusy || !api) {
      return
    }
    setSubmittingId(current.id)
    try {
      const res = await api.resolveApproval({
        approvalId: current.id,
        resolution,
        note: resolution === 'deny' && denyNote.trim() ? denyNote.trim() : null
      })
      if (res?.resolved) {
        setQueue((prev) => prev.filter((item) => item.id !== current.id))
        setDenyNote('')
        setShowNoteInput(false)
      }
    } catch {
      // Keep prompt visible so the user can retry.
    } finally {
      setSubmittingId(null)
    }
  }

  return (
    <>
      <Dialog open onOpenChange={() => undefined}>
        <DialogContent
          surface="security"
          showCloseButton={false}
          className="sm:max-w-xl"
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            void handleResolve('deny')
          }}
          onPointerDownOutside={(event) => {
            event.preventDefault()
          }}
        >
          <DialogHeader className="space-y-2">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-[#D9531E]/35 bg-[#D9531E]/12 text-[#D9531E]">
                  <ShieldAlert className="size-4" />
                </span>
                <div>
                  <DialogTitle className="text-base font-semibold leading-tight">
                    Agent permission requested
                  </DialogTitle>
                  <DialogDescription className="mt-0.5 text-xs text-muted-foreground">
                    {current.ruleMessage}
                  </DialogDescription>
                </div>
              </div>
              {queue.length > 1 ? (
                <SettingsBadge tone="accent">1 of {queue.length}</SettingsBadge>
              ) : null}
            </div>
          </DialogHeader>

          <div className="space-y-3.5 text-xs">
            {/* Compact metadata bar */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-y border-border/60 py-2 text-2xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 font-mono text-foreground">
                <Bot className="size-3.5 text-[#D9531E]" />
                {current.agentId}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-medium text-foreground">{formatOperationLabel(current.op)}</span>
              {current.projectName ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1 text-foreground">
                    <FolderGit2 className="size-3 text-muted-foreground" />
                    {current.projectName}
                  </span>
                </>
              ) : null}
              <span className="ml-auto rounded bg-muted/60 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                {current.ruleId}
              </span>
            </div>

            {/* Target path / command */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                  {isShell ? <Terminal className="size-3" /> : <FileCode2 className="size-3" />}
                  {isShell ? 'Command' : 'Target path'}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(current.target)
                    setCopiedTarget(true)
                    setTimeout(() => setCopiedTarget(false), 1500)
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {copiedTarget ? <Check className="size-3" /> : <Copy className="size-3" />}
                  {copiedTarget ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="scrollbar-sleek max-h-36 overflow-auto rounded-lg border border-border/70 bg-background/90 p-3 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                {current.target}
              </pre>
            </div>

            {current.agentReason ? (
              <div className="space-y-1 rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
                <p className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                  Agent reason
                </p>
                <p className="text-xs leading-relaxed text-foreground">{current.agentReason}</p>
              </div>
            ) : null}

            {current.contentPreview ? (
              <div className="space-y-1.5">
                <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                  Content preview
                </span>
                <pre className="scrollbar-sleek max-h-32 overflow-auto rounded-lg border border-border/60 bg-background/80 p-2.5 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
                  {current.contentPreview}
                </pre>
              </div>
            ) : null}

            {showNoteInput ? (
              <Input
                value={denyNote}
                onChange={(e) => setDenyNote(e.target.value)}
                placeholder="Guidance sent back to the agent when denying..."
                className="h-8 text-xs"
                disabled={isBusy}
                autoFocus
              />
            ) : (
              <button
                type="button"
                onClick={() => setShowNoteInput(true)}
                className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <MessageSquarePlus className="size-3.5" />
                <span>Add optional note if denying</span>
              </button>
            )}
          </div>

          <DialogFooter className="flex-wrap gap-2 border-t border-border/60 pt-3 sm:justify-between">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBusy}
              className="hover:border-destructive/50 hover:text-destructive"
              onClick={() => void handleResolve('deny')}
            >
              Deny
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => void handleResolve('once')}
              >
                Once
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => void handleResolve('session')}
              >
                Session
              </Button>
              {current.canAllowPermanentlyInProject ? (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={isBusy}
                  onClick={() => void handleResolve('project-permanent')}
                  className="bg-[#D9531E] text-white hover:bg-[#c04818]"
                >
                  Always allow in project
                </Button>
              ) : null}
              {current.canAllowPermanentlyGlobally ? (
                <Button
                  type="button"
                  variant={current.canAllowPermanentlyInProject ? 'outline' : 'default'}
                  size="sm"
                  disabled={isBusy}
                  onClick={() => void handleResolve('global-permanent')}
                  className={
                    current.canAllowPermanentlyInProject
                      ? undefined
                      : 'bg-[#D9531E] text-white hover:bg-[#c04818]'
                  }
                >
                  Always allow
                </Button>
              ) : null}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {violationBanner}
    </>
  )
}
