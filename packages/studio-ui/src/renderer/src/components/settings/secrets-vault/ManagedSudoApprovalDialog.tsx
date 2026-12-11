import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { Lock, ShieldAlert, ShieldCheck, Terminal } from 'lucide-react'
import type { SudoApprovalRequest } from '@harpia/protocol'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  computeRemainingApprovalSecs,
  isTerminalApprovalError
} from '../../../../../bridge/approval-expiration'
import {
  APPROVAL_FOCUS_COOLDOWN_MS,
  isTrustedApprovalEvent
} from '../../../../../bridge/StudioApprovalOverlay'
import { SettingsBadge } from '../form-controls/SettingsFormControls'

const TTL_OPTIONS = [
  { value: '0', label: 'One-time only (do not cache)' },
  { value: '900', label: 'Unlock session for 15 min' },
  { value: '3600', label: 'Unlock session for 1 hour' },
  { value: '14400', label: 'Unlock session for 4 hours' }
] as const

export function ManagedSudoApprovalDialog(): React.JSX.Element | null {
  const [queue, setQueue] = useState<SudoApprovalRequest[]>([])
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [ttlSeconds, setTtlSeconds] = useState('3600')
  const [saveAsRule, setSaveAsRule] = useState(false)
  const [ruleLabel, setRuleLabel] = useState('')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [terminalState, setTerminalState] = useState(false)
  const [remainingSecs, setRemainingSecs] = useState(0)
  const [cooldownActive, setCooldownActive] = useState(true)
  const activeSinceMsRef = useRef<number>(0)

  useEffect(() => {
    const api = window.api?.managedSudo
    if (!api) {
      return
    }
    let mounted = true
    void api
      .listPendingApprovals()
      .then((items) => {
        if (mounted && Array.isArray(items) && items.length > 0) {
          const now = Date.now()
          const valid = items.filter((item) => item.expiresAtMs > now)
          setQueue((prev) => {
            const seen = new Set(prev.map((item) => item.id))
            return [...prev, ...valid.filter((item) => !seen.has(item.id))]
          })
        }
      })
      .catch(() => {})

    const offRequest = api.onApprovalRequested((request) => {
      setQueue((prev) => (prev.some((item) => item.id === request.id) ? prev : [...prev, request]))
    })
    const offResolved = api.onApprovalResolved(({ id }) => {
      setQueue((prev) => prev.filter((item) => item.id !== id))
      setSubmittingId((cur) => (cur === id ? null : cur))
    })
    const offSession = api.onSessionChanged(({ unlocked }) => {
      setQueue((prev) => prev.map((item) => ({ ...item, sessionUnlocked: unlocked })))
    })
    return () => {
      mounted = false
      offRequest()
      offResolved()
      offSession()
    }
  }, [])

  const current = queue[0]

  useEffect(() => {
    setPassword('')
    setSaveAsRule(false)
    setRuleLabel('')
    setErrorMessage(null)
    setTerminalState(false)
    if (!current) {
      setCooldownActive(false)
      setRemainingSecs(0)
      return
    }
    activeSinceMsRef.current = Date.now()
    setCooldownActive(true)
    const cooldownTimer = window.setTimeout(() => {
      setCooldownActive(false)
    }, APPROVAL_FOCUS_COOLDOWN_MS)

    const updateRemaining = (): void => {
      const next = computeRemainingApprovalSecs(current.expiresAtMs)
      setRemainingSecs(next)
      if (next <= 0) {
        setTerminalState(true)
        setErrorMessage('This sudo approval request has expired. Dismiss to close.')
      }
    }
    updateRemaining()
    const expiryInterval = window.setInterval(updateRemaining, 1000)
    return () => {
      window.clearTimeout(cooldownTimer)
      window.clearInterval(expiryInterval)
    }
  }, [current?.id, current?.expiresAtMs])

  if (!current) {
    return null
  }

  const dismissCurrent = (id: string): void => {
    setPassword('')
    setSaveAsRule(false)
    setRuleLabel('')
    setErrorMessage(null)
    setTerminalState(false)
    setQueue((prev) => prev.filter((item) => item.id !== id))
    setSubmittingId((cur) => (cur === id ? null : cur))
  }

  const isBusy = submittingId === current.id
  const isExpired = remainingSecs <= 0
  const needsPassword = !current.sessionUnlocked
  const fullCommand =
    current.args.length > 0
      ? `sudo ${current.executable} ${current.args.join(' ')}`
      : `sudo ${current.executable}`

  const handleRespond = async (
    approved: boolean,
    event?: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLInputElement>
  ): Promise<void> => {
    const api = window.api?.managedSudo
    if (isBusy) {
      return
    }
    if (approved) {
      if (!isTrustedApprovalEvent(event)) {
        setErrorMessage('Authorization requires a direct human action.')
        return
      }
      if (
        cooldownActive ||
        Date.now() - activeSinceMsRef.current < APPROVAL_FOCUS_COOLDOWN_MS
      ) {
        setErrorMessage('Please review the command before authorizing.')
        return
      }
      if (isExpired || terminalState) {
        setErrorMessage('This sudo approval request has expired. Dismiss to close.')
        setTerminalState(true)
        return
      }
      if (needsPassword && !password) {
        setErrorMessage('Enter your sudo password to unlock and approve this command.')
        return
      }
    } else if (isExpired || terminalState || !api) {
      dismissCurrent(current.id)
      return
    }

    if (!api) {
      setErrorMessage('Managed Sudo service is unavailable. You can dismiss this prompt.')
      return
    }

    setSubmittingId(current.id)
    setErrorMessage(null)
    try {
      await api.respondApproval({
        id: current.id,
        approved,
        password: approved && needsPassword ? password : null,
        unlockTtlSeconds: approved && needsPassword ? Number(ttlSeconds) : null,
        saveAsRule: approved && current.canSaveRule ? saveAsRule : false,
        ruleLabel: approved && saveAsRule && ruleLabel.trim() ? ruleLabel.trim() : null
      })
      dismissCurrent(current.id)
    } catch (err) {
      if (!approved) {
        dismissCurrent(current.id)
      } else {
        if (isTerminalApprovalError(err)) {
          setTerminalState(true)
        }
        setErrorMessage(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setSubmittingId(null)
    }
  }

  const canDismissDirectly = isExpired || terminalState || Boolean(errorMessage)
  const approveDisabled =
    isBusy || isExpired || terminalState || cooldownActive || (needsPassword && !password)

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && canDismissDirectly) {
          dismissCurrent(current.id)
        }
      }}
    >
      <DialogContent
        surface="security"
        showCloseButton={canDismissDirectly}
        className="sm:max-w-lg"
        onEscapeKeyDown={(event) => {
          event.preventDefault()
          if (canDismissDirectly) {
            dismissCurrent(current.id)
          } else {
            void handleRespond(false)
          }
        }}
        onPointerDownOutside={(event) => {
          event.preventDefault()
        }}
      >
        <DialogHeader>
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="flex items-center gap-2 text-sm">
              <ShieldAlert className="size-4 shrink-0 text-amber-400" />
              <span>Managed Sudo Approval</span>
            </DialogTitle>
            <div className="flex items-center gap-1.5">
              {queue.length > 1 ? (
                <SettingsBadge tone="muted">1 of {queue.length}</SettingsBadge>
              ) : null}
              <span className="rounded-md border border-border bg-background px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                {isExpired ? 'Expired' : `${remainingSecs}s`}
              </span>
            </div>
          </div>
          <DialogDescription className="text-xs text-muted-foreground">
            An autonomous agent requested elevated execution through Harpia Managed Sudo.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                Requester
              </span>
              <span className="font-mono text-xs text-foreground">{current.requester}</span>
            </div>
            {current.sessionUnlocked ? (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-2xs font-medium text-emerald-400">
                <ShieldCheck className="size-3" />
                Session unlocked
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 text-2xs font-medium text-amber-400">
                <Lock className="size-3" />
                Password required
              </span>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
              <Terminal className="size-3" />
              <span>Elevated command (argv, no shell)</span>
            </div>
            <pre className="scrollbar-sleek max-h-40 overflow-auto rounded-md border border-border/60 bg-background/90 p-2.5 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
              {fullCommand}
            </pre>
            {current.cwd ? (
              <p className="font-mono text-2xs text-muted-foreground">cwd: {current.cwd}</p>
            ) : null}
          </div>

          <p className="rounded-md border border-border/50 bg-card/40 px-3 py-2 text-2xs text-muted-foreground">
            {current.riskReason}
          </p>

          {needsPassword ? (
            <div className="space-y-2 rounded-md border border-border/60 bg-muted/15 p-3">
              <label className="block text-2xs font-medium text-foreground">
                Sudo password (sealed in RAM with AES-256-GCM, never saved to disk)
              </label>
              <Input
                type="password"
                autoFocus
                placeholder="Enter your sudo password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !approveDisabled) {
                    e.preventDefault()
                    void handleRespond(true, e)
                  }
                }}
                disabled={isBusy || isExpired || terminalState}
              />
              <Select
                value={ttlSeconds}
                onValueChange={setTtlSeconds}
                disabled={isBusy || isExpired || terminalState}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TTL_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}

          {current.canSaveRule ? (
            <div className="space-y-2 rounded-md border border-border/50 bg-card/30 px-3 py-2">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={saveAsRule}
                  onChange={(e) => setSaveAsRule(e.target.checked)}
                  disabled={isBusy || isExpired || terminalState}
                  className="size-3.5 rounded border-border"
                />
                <span>Pre-authorize this exact command for future agent runs</span>
              </label>
              {saveAsRule ? (
                <Input
                  placeholder="Optional rule label (e.g. Restart nginx)"
                  value={ruleLabel}
                  onChange={(e) => setRuleLabel(e.target.value)}
                  disabled={isBusy || isExpired || terminalState}
                  className="h-8 text-xs"
                />
              ) : null}
            </div>
          ) : null}

          {errorMessage ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-2xs text-destructive"
            >
              {errorMessage}
            </div>
          ) : null}
        </div>

        <DialogFooter className="gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isBusy}
            onClick={() => void handleRespond(false)}
          >
            {canDismissDirectly ? 'Dismiss' : 'Deny'}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={approveDisabled}
            onClick={(e) => void handleRespond(true, e)}
          >
            {isBusy ? 'Authorizing...' : isExpired ? 'Expired' : 'Approve'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
