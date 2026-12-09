import { useCallback, useEffect, useState } from 'react'
import type {
  ApprovalRequestRecord,
  ApprovalResolveParams,
  ApprovalResolveResult,
  HarpiaTransport
} from '@harpia/protocol'
import { KeyRound, Lock, ShieldAlert, X } from 'lucide-react'

export function StudioApprovalOverlay({
  transport
}: {
  transport: HarpiaTransport
}): React.JSX.Element | null {
  const [queue, setQueue] = useState<ApprovalRequestRecord[]>([])
  const [confirmationCode, setConfirmationCode] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [remainingSecs, setRemainingSecs] = useState(0)

  const request = queue[0] ?? null

  useEffect(() => {
    let cancelled = false
    transport
      .call<ApprovalRequestRecord[]>('control.approval.list', { pendingOnly: true })
      .then((items) => {
        if (!cancelled && Array.isArray(items)) {
          setQueue(items.filter((item) => item.status === 'pending'))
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
      setQueue((prev) => (prev.some((p) => p.id === rec.id) ? prev : [rec, ...prev]))
    })
    const unsubRes = transport.subscribe('approval.resolved', (evt) => {
      const rec = evt.payload as ApprovalRequestRecord | null
      if (!rec || typeof rec.id !== 'string') return
      setQueue((prev) => prev.filter((p) => p.id !== rec.id))
    })
    return () => {
      unsubReq()
      unsubRes()
    }
  }, [transport])

  useEffect(() => {
    setConfirmationCode('')
    setSecretValue('')
    setError(null)
    setSubmitting(false)
  }, [request?.id])

  useEffect(() => {
    if (!request) return
    const tick = () => {
      setRemainingSecs(Math.max(0, Math.ceil((request.expiresAtMs - Date.now()) / 1000)))
    }
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [request])

  const handleDecision = useCallback(
    async (approve: boolean) => {
      if (!request) return
      setError(null)
      setSubmitting(true)
      try {
        const params: ApprovalResolveParams = {
          requestId: request.id,
          approve,
          confirmationCode: request.requiresStrong2fa && approve ? confirmationCode.trim() : null,
          secretValue: request.secretFillSpec && approve ? secretValue : null,
          reason: approve ? null : 'Denied by user in Harpia Approval Modal'
        }
        await transport.call<ApprovalResolveResult>('control.approval.resolve', params)
        setQueue((prev) => prev.filter((p) => p.id !== request.id))
        setConfirmationCode('')
        setSecretValue('')
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setSubmitting(false)
      }
    },
    [confirmationCode, request, secretValue, transport]
  )

  if (!request) return null

  const isSecretFill = Boolean(request.secretFillSpec)
  const needs2Fa = request.requiresStrong2fa
  const codeMatches =
    !needs2Fa ||
    (Boolean(request.challengeCode) && confirmationCode.trim() === request.challengeCode)
  const canApprove =
    !submitting && remainingSecs > 0 && codeMatches && (!isSecretFill || secretValue.length > 0)

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="harpia-studio-approval-title"
    >
      <div className="w-full max-w-lg rounded-lg border border-[#D9531E]/60 bg-[#0F1115] text-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-md bg-[#D9531E]/15 text-[#D9531E]">
              {isSecretFill ? <KeyRound className="size-4" /> : <ShieldAlert className="size-4" />}
            </span>
            <div>
              <h2 id="harpia-studio-approval-title" className="text-sm font-semibold text-white">
                {isSecretFill
                  ? 'Human-Only Secret Entry'
                  : needs2Fa
                    ? '2FA Security Approval Required'
                    : 'Agent Action Approval Required'}
              </h2>
              <p className="text-xs text-zinc-400">
                Requested by{' '}
                <span className="font-mono text-zinc-200">
                  {request.callerAgent ?? request.callerKind}
                </span>
                {queue.length > 1 ? ` · ${queue.length} pending` : ''}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="rounded bg-white/5 px-2 py-0.5 font-mono text-xs text-zinc-300">
              {remainingSecs}s
            </span>
            <button
              type="button"
              onClick={() => void handleDecision(false)}
              disabled={submitting}
              aria-label="Deny request"
              className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
            >
              <X className="size-4" />
            </button>
          </div>
        </div>

        <div className="space-y-4 px-5 py-4 text-sm">
          <div className="rounded-md border border-white/10 bg-white/[0.03] p-3">
            <div className="text-xs uppercase tracking-wide text-zinc-400">Action</div>
            <div className="mt-1 font-medium text-white">{request.summary}</div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-zinc-400">
              <span>method: {request.method}</span>
              <span>sha256: {request.payloadSha256.slice(0, 12)}</span>
            </div>
          </div>

          {isSecretFill && request.secretFillSpec ? (
            <div className="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-950/20 p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-300">
                <Lock className="size-3.5" />
                Zero-Plaintext Guarantee
              </div>
              <p className="text-xs text-zinc-300">
                This value is sealed directly into your local encrypted Vault (
                <span className="font-mono text-white">{request.secretFillSpec.name}</span> ·{' '}
                {request.secretFillSpec.scope} scope). The AI agent can{' '}
                <strong className="text-white">never</strong> read its value.
              </p>
              <label className="block pt-1">
                <span className="text-xs text-zinc-300">Secret value</span>
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={secretValue}
                  onChange={(e) => setSecretValue(e.target.value)}
                  placeholder={`Enter value for ${request.secretFillSpec.name}`}
                  className="mt-1 w-full rounded-md border border-white/15 bg-black/50 px-3 py-2 font-mono text-sm text-white placeholder:text-zinc-500 focus:border-[#D9531E] focus:outline-none"
                />
              </label>
            </div>
          ) : null}

          {needs2Fa && request.challengeCode ? (
            <div className="space-y-2 rounded-md border border-[#D9531E]/40 bg-[#D9531E]/5 p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-zinc-200">
                  Type this 2FA verification code to approve:
                </span>
                <span className="select-all rounded bg-black/60 px-2.5 py-1 font-mono text-base font-bold tracking-widest text-[#D9531E]">
                  {request.challengeCode}
                </span>
              </div>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                maxLength={6}
                value={confirmationCode}
                onChange={(e) => setConfirmationCode(e.target.value)}
                placeholder="Enter 6-digit code"
                className="w-full rounded-md border border-white/15 bg-black/50 px-3 py-2 font-mono text-sm tracking-widest text-white placeholder:text-zinc-500 focus:border-[#D9531E] focus:outline-none"
              />
            </div>
          ) : null}

          {error ? (
            <div className="rounded-md border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-white/10 px-5 py-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision(false)}
            className="rounded-md border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={!canApprove}
            onClick={() => void handleDecision(true)}
            className="rounded-md bg-[#D9531E] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#e55e28] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {submitting
              ? 'Processing...'
              : isSecretFill
                ? 'Seal Secret in Vault'
                : 'Approve Action'}
          </button>
        </div>
      </div>
    </div>
  )
}
