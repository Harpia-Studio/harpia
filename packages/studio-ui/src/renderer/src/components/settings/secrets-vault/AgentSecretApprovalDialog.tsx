import { useCallback, useEffect, useState, type MouseEvent } from 'react'
import {
  parseApprovalDetail,
  type AgentSecretApprovalRequest
} from '../../../../../shared/agent-secrets/agent-secret-approval-types'
import { HumanAuthorizationModal } from '../../../../../bridge/HumanAuthorizationModal'

const APPROVAL_TIMEOUT_SECS = 90

export function AgentSecretApprovalDialog(): React.JSX.Element | null {
  const [queue, setQueue] = useState<AgentSecretApprovalRequest[]>([])
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  const [remainingSecs, setRemainingSecs] = useState(APPROVAL_TIMEOUT_SECS)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const api = window.api?.cliVault
    if (!api) {
      return
    }
    let mounted = true
    void api.listPendingApprovals?.().then((items) => {
      if (mounted && Array.isArray(items) && items.length > 0) {
        setQueue((prev) => {
          const seen = new Set(prev.map((item) => item.id))
          return [...prev, ...items.filter((item) => !seen.has(item.id))]
        })
      }
    })
    const offRequest = api.onSecretApprovalRequest?.((request) => {
      setQueue((prev) => (prev.some((item) => item.id === request.id) ? prev : [...prev, request]))
    })
    const offResolved = api.onSecretApprovalResolved?.(({ id }) => {
      setQueue((prev) => prev.filter((item) => item.id !== id))
      setSubmittingId((cur) => (cur === id ? null : cur))
    })
    return () => {
      mounted = false
      offRequest?.()
      offResolved?.()
    }
  }, [])

  const current = queue[0] ?? null
  const isBusy = current !== null && submittingId === current.id

  const handleRespond = useCallback(
    async (allowed: boolean, event?: MouseEvent<HTMLButtonElement>): Promise<void> => {
      if (!current || isBusy || !window.api?.cliVault?.respondApproval) {
        return
      }
      if (allowed && event && !event.isTrusted) {
        setError('Authorization requires a direct human click.')
        return
      }
      setError(null)
      setSubmittingId(current.id)
      try {
        await window.api.cliVault.respondApproval({ id: current.id, allowed })
        setQueue((prev) => prev.filter((item) => item.id !== current.id))
      } catch (err) {
        if (!allowed) {
          // Denying or expiring always closes the modal locally even if already expired upstream.
          setQueue((prev) => prev.filter((item) => item.id !== current.id))
        } else {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setSubmittingId(null)
      }
    },
    [current, isBusy]
  )

  useEffect(() => {
    if (!current) return
    setError(null)
    const expiresAtMs = Date.now() + APPROVAL_TIMEOUT_SECS * 1000
    const tick = () => {
      const next = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000))
      setRemainingSecs(next)
      if (next <= 0) {
        setQueue((prev) => prev.filter((item) => item.id !== current.id))
        void window.api?.cliVault
          ?.respondApproval?.({ id: current.id, allowed: false })
          .catch(() => {})
      }
    }
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [current?.id])

  if (!current) {
    return null
  }

  const parsed = parseApprovalDetail(current.detail)
  const profileOrScope = parsed.profile
    ? { label: 'Profile', value: parsed.profile }
    : parsed.scope
      ? { label: 'Scope', value: parsed.scope }
      : null

  return (
    <HumanAuthorizationModal
      kind={parsed.command ? 'cli-execution' : 'protected-action'}
      title={current.title}
      requester={parsed.profile ?? 'CLI Vault'}
      queueCount={queue.length}
      remainingSecs={remainingSecs}
      summary={current.message}
      profileOrScope={profileOrScope}
      sealedSecrets={parsed.secrets}
      command={parsed.command}
      notes={parsed.notes}
      denyLabel={current.denyLabel || 'Deny'}
      authorizeLabel={current.allowLabel || 'Yes, I authorize CLI'}
      submitting={isBusy}
      error={error}
      onDeny={() => void handleRespond(false)}
      onAuthorize={(e) => void handleRespond(true, e)}
    />
  )
}
