import { useCallback, useEffect, useState, type MouseEvent } from 'react'
import type {
  ApprovalRequestRecord,
  ApprovalResolveParams,
  ApprovalResolveResult,
  HarpiaTransport
} from '@harpia/protocol'
import { HumanAuthorizationModal, inferAuthorizationKind } from './HumanAuthorizationModal'
import { computeRemainingApprovalSecs, isTerminalApprovalError } from './approval-expiration'

export function StudioApprovalOverlay({
  transport
}: {
  transport: HarpiaTransport
}): React.JSX.Element | null {
  const [queue, setQueue] = useState<ApprovalRequestRecord[]>([])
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
          const now = Date.now()
          setQueue(items.filter((item) => item.status === 'pending' && item.expiresAtMs > now))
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
    setSecretValue('')
    setError(null)
    setSubmitting(false)
  }, [request?.id])

  const dismissRequest = useCallback((id: string) => {
    setQueue((prev) => prev.filter((p) => p.id !== id))
    setSecretValue('')
    setError(null)
  }, [])

  const handleDecision = useCallback(
    async (approve: boolean, event?: MouseEvent<HTMLButtonElement>) => {
      if (!request) return
      if (approve && event && !event.isTrusted) {
        setError('Authorization requires a direct human click.')
        return
      }
      if (!approve && computeRemainingApprovalSecs(request.expiresAtMs) <= 0) {
        // Already expired: close immediately without failing on backend "already Expired".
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
            request.requiresStrong2fa && approve ? (request.challengeCode ?? null) : null,
          secretValue: request.secretFillSpec && approve ? secretValue : null,
          reason: approve ? null : 'Denied by user in Harpia Authorization Modal'
        }
        await transport.call<ApprovalResolveResult>('control.approval.resolve', params)
        dismissRequest(request.id)
      } catch (err) {
        if (!approve || isTerminalApprovalError(err)) {
          // Never trap the user on an expired/resolved request when denying or after expiry.
          dismissRequest(request.id)
        } else {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setSubmitting(false)
      }
    },
    [dismissRequest, request, secretValue, transport]
  )

  useEffect(() => {
    if (!request) return
    const tick = () => {
      const next = computeRemainingApprovalSecs(request.expiresAtMs)
      setRemainingSecs(next)
      if (next <= 0) {
        // Auto-close immediately on timeout so the modal never gets stuck on an expired request.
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

  return (
    <HumanAuthorizationModal
      kind={kind}
      title={title}
      requester={request.callerAgent ?? request.callerKind}
      queueCount={queue.length}
      remainingSecs={remainingSecs}
      summary={request.summary}
      method={request.method}
      payloadHash={request.payloadSha256}
      secretSpec={
        request.secretFillSpec
          ? { name: request.secretFillSpec.name, scope: request.secretFillSpec.scope }
          : null
      }
      secretValue={secretValue}
      onSecretValueChange={setSecretValue}
      submitting={submitting}
      error={error}
      onDeny={() => void handleDecision(false)}
      onAuthorize={(e) => void handleDecision(true, e)}
    />
  )
}
