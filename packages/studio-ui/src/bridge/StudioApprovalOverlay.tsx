import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import {
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  ShieldCheck,
  Terminal,
  UserCheck
} from 'lucide-react'
import type {
  ApprovalRequestRecord,
  ApprovalResolveParams,
  ApprovalResolveResult,
  HarpiaTransport
} from '@harpia/protocol'
import { inferAuthorizationKind } from './HumanAuthorizationModal'
import { computeRemainingApprovalSecs, isTerminalApprovalError } from './approval-expiration'

export const APPROVAL_FOCUS_COOLDOWN_MS = 500

export function enqueueApprovalFifo(
  prev: readonly ApprovalRequestRecord[],
  incoming: ApprovalRequestRecord
): ApprovalRequestRecord[] {
  if (prev.some((item) => item.id === incoming.id)) {
    return prev.slice()
  }
  return [...prev, incoming]
}

export function isTrustedApprovalEvent(
  event?: { isTrusted?: boolean } | null
): boolean {
  return Boolean(event && event.isTrusted === true)
}

export function canSubmitApprovalDecision(params: {
  submitting: boolean
  remainingSecs: number
  cooldownActive: boolean
  requiresStrong2fa: boolean
  expectedChallengeCode: string | null
  confirmationCodeInput: string
  hasSecretSpec: boolean
  secretValue: string
}): boolean {
  if (params.submitting || params.remainingSecs <= 0 || params.cooldownActive) {
    return false
  }
  if (params.hasSecretSpec && params.secretValue.length === 0) {
    return false
  }
  if (params.requiresStrong2fa) {
    const typed = params.confirmationCodeInput.trim()
    if (!typed) {
      return false
    }
    if (!params.expectedChallengeCode) {
      return false
    }
    if (typed !== params.expectedChallengeCode.trim()) {
      return false
    }
  }
  return true
}

export function StudioApprovalOverlay({
  transport
}: {
  transport: HarpiaTransport
}): React.JSX.Element | null {
  const [queue, setQueue] = useState<ApprovalRequestRecord[]>([])
  const [secretValue, setSecretValue] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [confirmationCodeInput, setConfirmationCodeInput] = useState('')
  const [challengeCodesById, setChallengeCodesById] = useState<Record<string, string>>({})
  const [loadingChallenge, setLoadingChallenge] = useState(false)
  const [cooldownActive, setCooldownActive] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [remainingSecs, setRemainingSecs] = useState(0)
  const activeSinceMsRef = useRef<number>(0)

  const request = queue[0] ?? null

  useEffect(() => {
    let cancelled = false
    transport
      .call<ApprovalRequestRecord[]>('control.approval.list', { pendingOnly: true })
      .then((items) => {
        if (!cancelled && Array.isArray(items)) {
          const now = Date.now()
          const pending = items
            .filter((item) => item.status === 'pending' && item.expiresAtMs > now)
            .sort((a, b) => a.createdAtMs - b.createdAtMs)
          setQueue(pending)
          const codes: Record<string, string> = {}
          for (const item of pending) {
            if (typeof item.challengeCode === 'string' && item.challengeCode.trim()) {
              codes[item.id] = item.challengeCode.trim()
            }
          }
          if (Object.keys(codes).length > 0) {
            setChallengeCodesById((prev) => ({ ...prev, ...codes }))
          }
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [transport])

  useEffect(() => {
    if (!transport.subscribe) return
    const unsubReq = transport.subscribe('approval.requested', (evt) => {
      const rec = evt.payload as ApprovalRequestRecord | null
      if (!rec || typeof rec.id !== 'string') return
      setQueue((prev) => enqueueApprovalFifo(prev, rec))
    })
    const unsubRes = transport.subscribe('approval.resolved', (evt) => {
      const rec = evt.payload as ApprovalRequestRecord | null
      if (!rec || typeof rec.id !== 'string') return
      setQueue((prev) => prev.filter((p) => p.id !== rec.id))
      setChallengeCodesById((prev) => {
        if (!(rec.id in prev)) return prev
        const next = { ...prev }
        delete next[rec.id]
        return next
      })
    })
    return () => {
      unsubReq()
      unsubRes()
    }
  }, [transport])

  useEffect(() => {
    setSecretValue('')
    setShowSecret(false)
    setConfirmationCodeInput('')
    setError(null)
    setSubmitting(false)
    if (!request) {
      setCooldownActive(false)
      return
    }
    activeSinceMsRef.current = Date.now()
    setCooldownActive(true)
    const timer = window.setTimeout(() => {
      setCooldownActive(false)
    }, APPROVAL_FOCUS_COOLDOWN_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [request?.id])

  const expectedChallengeCode = request
    ? (request.challengeCode?.trim() || challengeCodesById[request.id] || null)
    : null

  useEffect(() => {
    if (!request || !request.requiresStrong2fa || expectedChallengeCode) {
      setLoadingChallenge(false)
      return
    }
    let cancelled = false
    setLoadingChallenge(true)
    transport
      .call<ApprovalRequestRecord[]>('control.approval.list', { pendingOnly: true })
      .then((items) => {
        if (cancelled || !Array.isArray(items)) return
        const match = items.find((item) => item.id === request.id)
        if (match?.challengeCode && match.challengeCode.trim()) {
          const code = match.challengeCode.trim()
          setChallengeCodesById((prev) => ({ ...prev, [request.id]: code }))
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? `Could not load verification code: ${err.message}`
              : 'Could not load verification code.'
          )
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingChallenge(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [expectedChallengeCode, request, transport])

  const dismissRequest = useCallback((id: string) => {
    setQueue((prev) => prev.filter((p) => p.id !== id))
    setChallengeCodesById((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
    setSecretValue('')
    setConfirmationCodeInput('')
    setError(null)
  }, [])

  const handleDecision = useCallback(
    async (approve: boolean, event?: MouseEvent<HTMLButtonElement>) => {
      if (!request) return
      if (approve) {
        if (!isTrustedApprovalEvent(event)) {
          setError('Authorization requires a direct human click.')
          return
        }
        if (
          cooldownActive ||
          Date.now() - activeSinceMsRef.current < APPROVAL_FOCUS_COOLDOWN_MS
        ) {
          setError('Please review the request before authorizing.')
          return
        }
        if (request.requiresStrong2fa) {
          const typed = confirmationCodeInput.trim()
          if (!expectedChallengeCode) {
            setError('Verification code is not available yet.')
            return
          }
          if (typed !== expectedChallengeCode) {
            setError('Entered verification code does not match.')
            return
          }
        }
      }
      if (!approve && computeRemainingApprovalSecs(request.expiresAtMs) <= 0) {
        dismissRequest(request.id)
        return
      }
      setError(null)
      setSubmitting(true)
      try {
        const params: ApprovalResolveParams = {
          requestId: request.id,
          approve,
          confirmationCode:
            request.requiresStrong2fa && approve ? confirmationCodeInput.trim() : null,
          secretValue: request.secretFillSpec && approve ? secretValue : null,
          reason: approve ? null : 'Denied by user in Harpia Authorization Modal'
        }
        await transport.call<ApprovalResolveResult>('control.approval.resolve', params)
        dismissRequest(request.id)
      } catch (err) {
        if (!approve || isTerminalApprovalError(err)) {
          dismissRequest(request.id)
        } else {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setSubmitting(false)
      }
    },
    [
      confirmationCodeInput,
      cooldownActive,
      dismissRequest,
      expectedChallengeCode,
      request,
      secretValue,
      transport
    ]
  )

  useEffect(() => {
    if (!request) return
    const tick = () => {
      const next = computeRemainingApprovalSecs(request.expiresAtMs)
      setRemainingSecs(next)
      if (next <= 0) {
        dismissRequest(request.id)
        void transport
          .call<ApprovalResolveResult>('control.approval.resolve', {
            requestId: request.id,
            approve: false,
            confirmationCode: null,
            secretValue: null,
            reason: 'Timed out after 90 seconds in Harpia Authorization Modal'
          })
          .catch(() => {})
      }
    }
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [dismissRequest, request, transport])

  if (!request) return null

  const kind = inferAuthorizationKind(request.method, Boolean(request.secretFillSpec))
  const title =
    kind === 'secret-entry'
      ? 'Human-Only Secret Entry'
      : kind === 'cli-execution'
        ? 'CLI Execution Authorization'
        : 'Protected Permission Authorization'
  const isSecretEntry = kind === 'secret-entry' && Boolean(request.secretFillSpec)
  const isExpired = remainingSecs <= 0
  const canAuthorize = canSubmitApprovalDecision({
    submitting,
    remainingSecs,
    cooldownActive,
    requiresStrong2fa: Boolean(request.requiresStrong2fa),
    expectedChallengeCode,
    confirmationCodeInput,
    hasSecretSpec: isSecretEntry,
    secretValue
  })
  const resolvedAuthorizeLabel = isSecretEntry
    ? 'Seal Secret & Authorize'
    : kind === 'cli-execution'
      ? 'Yes, I authorize CLI'
      : 'Yes, I authorize'
  const HeaderIcon =
    kind === 'secret-entry'
      ? KeyRound
      : kind === 'cli-execution'
        ? Terminal
        : ShieldCheck
  const requester = request.callerAgent ?? request.callerKind

  return (
    <div
      className="harpia-approval-backdrop-motion fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-4 backdrop-blur-[2px]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="harpia-human-auth-title"
      aria-describedby="harpia-human-auth-summary"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
    >
      <div className="harpia-approval-dialog-motion w-full max-w-lg overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]">
              <HeaderIcon className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2
                id="harpia-human-auth-title"
                className="truncate text-sm font-semibold text-foreground"
              >
                {title}
              </h2>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                Requested by <span className="font-mono text-foreground/90">{requester}</span>
                {queue.length > 1 ? ` · 1 of ${queue.length} pending` : ''}
              </p>
            </div>
          </div>
          <span
            className="shrink-0 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
            aria-label={`${remainingSecs} seconds remaining`}
          >
            {remainingSecs}s
          </span>
        </div>

        <div className="max-h-[min(62vh,520px)] space-y-4 overflow-y-auto px-5 py-4 text-sm scrollbar-sleek">
          <div className="rounded-lg border border-border bg-background/85 p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {kind === 'cli-execution'
                ? 'CLI Request'
                : kind === 'secret-entry'
                  ? 'Secret Request'
                  : 'Protected Action'}
            </div>
            <div
              id="harpia-human-auth-summary"
              className="mt-1.5 text-sm font-medium leading-snug text-foreground"
            >
              {request.summary}
            </div>
            {request.method || request.payloadSha256 ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-muted-foreground">
                {request.method ? <span>method: {request.method}</span> : null}
                {request.payloadSha256 ? (
                  <span>sha256: {request.payloadSha256.slice(0, 12)}</span>
                ) : null}
              </div>
            ) : null}
          </div>

          {isSecretEntry && request.secretFillSpec ? (
            <div className="space-y-2.5 rounded-lg border border-border bg-background/85 p-3.5">
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <Lock
                  className="size-3.5 shrink-0 text-[var(--harpia-rust-ink)]"
                  aria-hidden="true"
                />
                <span>Zero-Plaintext Vault Seal</span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Sealed directly into your local encrypted Vault (
                <span className="font-mono text-foreground">{request.secretFillSpec.name}</span> ·{' '}
                {request.secretFillSpec.scope} scope). AI agents can{' '}
                <strong className="font-medium text-foreground">never</strong> read its value.
              </p>
              <label className="block pt-1">
                <span className="text-xs font-medium text-foreground/90">Secret value</span>
                <div className="relative mt-1.5">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    autoComplete="off"
                    autoFocus
                    spellCheck={false}
                    value={secretValue}
                    onChange={(e) => setSecretValue(e.target.value)}
                    placeholder={`Enter value for ${request.secretFillSpec.name}`}
                    className="w-full rounded-md border border-border bg-card py-2 pl-3 pr-9 font-mono text-sm text-foreground placeholder:text-muted-foreground/70 outline-none focus:border-[var(--harpia-rust-ring)] focus:ring-2 focus:ring-[var(--harpia-rust-ring)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret((prev) => !prev)}
                    aria-label={showSecret ? 'Hide secret value' : 'Show secret value'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground hover:text-foreground"
                  >
                    {showSecret ? (
                      <EyeOff className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Eye className="size-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </label>
            </div>
          ) : null}

          {request.requiresStrong2fa ? (
            <div className="space-y-2.5 rounded-lg border border-[var(--harpia-rust-ring)] bg-background/85 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-foreground">
                  Strong 2FA Confirmation Required
                </span>
                {expectedChallengeCode ? (
                  <span
                    data-testid="harpia-approval-challenge-code"
                    className="select-none rounded-md border border-border bg-card px-2.5 py-0.5 font-mono text-sm font-semibold tracking-widest text-foreground"
                  >
                    {expectedChallengeCode}
                  </span>
                ) : (
                  <span className="font-mono text-xs text-muted-foreground">
                    {loadingChallenge ? 'Loading code...' : 'Code unavailable'}
                  </span>
                )}
              </div>
              <label className="block">
                <span className="text-xs text-muted-foreground">
                  Type the verification code above to enable authorization
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  spellCheck={false}
                  value={confirmationCodeInput}
                  onChange={(e) => setConfirmationCodeInput(e.target.value)}
                  placeholder="Enter 6-digit verification code"
                  className="mt-1.5 w-full rounded-md border border-border bg-card px-3 py-2 font-mono text-sm tracking-widest text-foreground placeholder:tracking-normal placeholder:text-muted-foreground/70 outline-none focus:border-[var(--harpia-rust-ring)] focus:ring-2 focus:ring-[var(--harpia-rust-ring)]"
                />
              </label>
            </div>
          ) : null}

          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <UserCheck className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>
              Only a direct human click here can authorize. Click Deny or wait for the 90s timeout
              to reject.
            </span>
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-border bg-background/40 px-5 py-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision(false)}
            className="rounded-md border border-border bg-background px-3.5 py-2 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={!canAuthorize}
            onClick={(e) => void handleDecision(true, e)}
            className="rounded-md bg-[var(--harpia-rust-fill)] px-4 py-2 text-xs font-semibold text-white outline-none motion-safe:transition-[background-color,transform] motion-safe:duration-150 hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] motion-safe:active:scale-[0.98] motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {submitting
              ? 'Authorizing...'
              : isExpired
                ? 'Request expired'
                : cooldownActive
                  ? 'Reviewing...'
                  : resolvedAuthorizeLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
