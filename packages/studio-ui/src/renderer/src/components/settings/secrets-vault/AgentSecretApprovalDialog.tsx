import { useCallback, useEffect, useState, type MouseEvent } from 'react'
import { KeyRound, ShieldCheck, Terminal, UserCheck } from 'lucide-react'
import {
  parseApprovalDetail,
  type AgentSecretApprovalRequest
} from '../../../../../shared/agent-secrets/agent-secret-approval-types'

const APPROVAL_TIMEOUT_SECS = 90

type ApprovalSource = 'cli-vault' | 'policy'

type NormalizedApprovalItem = AgentSecretApprovalRequest & {
  source: ApprovalSource
  expiresAtMs?: number
  canAlwaysAllow: boolean
}

type PolicyApprovalFallbackApi = {
  listPendingApprovals?: () => Promise<unknown[]>
  resolveApproval?: (params: {
    approvalId: string
    resolution: 'allow-once' | 'allow-always-project' | 'allow-always-global' | 'deny'
  }) => Promise<unknown>
  onApprovalRequested?: (cb: (req: unknown) => void) => () => void
  onApprovalResolved?: (cb: (evt: unknown) => void) => () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function normalizeIncomingApproval(
  raw: unknown,
  source: ApprovalSource
): NormalizedApprovalItem | null {
  if (!isRecord(raw)) {
    return null
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
  if (!id) {
    return null
  }

  const createdAt =
    typeof raw.createdAt === 'number'
      ? raw.createdAt
      : typeof raw.createdAtMs === 'number'
        ? raw.createdAtMs
        : Date.now()
  const expiresAtMs =
    typeof raw.expiresAtMs === 'number' && Number.isFinite(raw.expiresAtMs)
      ? raw.expiresAtMs
      : undefined

  if (typeof raw.detail === 'string' && typeof raw.title === 'string') {
    return {
      id,
      title: raw.title,
      message: typeof raw.message === 'string' ? raw.message : '',
      detail: raw.detail,
      denyLabel: typeof raw.denyLabel === 'string' && raw.denyLabel ? raw.denyLabel : 'Deny',
      allowLabel:
        typeof raw.allowLabel === 'string' && raw.allowLabel
          ? raw.allowLabel
          : 'Yes, I authorize CLI',
      createdAt,
      expiresAtMs,
      source,
      canAlwaysAllow: raw.canAlwaysAllow !== false
    }
  }

  // Fallback mapping for policy approval payloads (`PendingPolicyApproval` shape).
  const ruleName =
    typeof raw.ruleName === 'string' && raw.ruleName.trim()
      ? raw.ruleName.trim()
      : 'Agent authorization request'
  const message =
    typeof raw.message === 'string' && raw.message.trim()
      ? raw.message.trim()
      : 'An AI agent requested approval for a protected action.'
  const detailLines: string[] = []
  if (typeof raw.agentId === 'string' && raw.agentId.trim()) {
    detailLines.push(`Profile: ${raw.agentId.trim()}`)
  }
  if (typeof raw.projectName === 'string' && raw.projectName.trim()) {
    detailLines.push(`Scope: ${raw.projectName.trim()}`)
  }
  if (typeof raw.target === 'string' && raw.target.trim()) {
    detailLines.push(`Command: ${raw.target.trim()}`)
  }
  if (typeof raw.reason === 'string' && raw.reason.trim()) {
    detailLines.push(raw.reason.trim())
  }

  return {
    id,
    title: ruleName,
    message,
    detail: detailLines.join('\n'),
    denyLabel: 'Deny',
    allowLabel: 'Authorize once',
    createdAt,
    expiresAtMs,
    source,
    canAlwaysAllow: true
  }
}

function extractResolvedId(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return null
  }
  if (typeof payload.id === 'string' && payload.id.trim()) {
    return payload.id.trim()
  }
  if (typeof payload.approvalId === 'string' && payload.approvalId.trim()) {
    return payload.approvalId.trim()
  }
  return null
}

function getPolicyFallbackApi(): PolicyApprovalFallbackApi | undefined {
  const api = window.api as
    | (typeof window.api & { policy?: PolicyApprovalFallbackApi })
    | undefined
  return api?.policy
}

export function AgentSecretApprovalDialog(): React.JSX.Element | null {
  const [queue, setQueue] = useState<NormalizedApprovalItem[]>([])
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  const [remainingSecs, setRemainingSecs] = useState(APPROVAL_TIMEOUT_SECS)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const cliApi = window.api?.cliVault
    const policyApi = getPolicyFallbackApi()
    if (!cliApi && !policyApi) {
      return
    }
    let mounted = true
    const cleanups: Array<() => void> = []

    const enqueue = (item: NormalizedApprovalItem | null): void => {
      if (!item || !mounted) {
        return
      }
      setQueue((prev) => (prev.some((existing) => existing.id === item.id) ? prev : [...prev, item]))
    }

    const removeById = (id: string | null): void => {
      if (!id || !mounted) {
        return
      }
      setQueue((prev) => prev.filter((item) => item.id !== id))
      setSubmittingId((cur) => (cur === id ? null : cur))
    }

    if (cliApi?.listPendingApprovals) {
      void cliApi
        .listPendingApprovals()
        .then((items) => {
          if (mounted && Array.isArray(items)) {
            for (const raw of items) {
              enqueue(normalizeIncomingApproval(raw, 'cli-vault'))
            }
          }
        })
        .catch(() => {})
    }

    const hasCliSubscriptions = typeof cliApi?.onSecretApprovalRequest === 'function'
    if (hasCliSubscriptions) {
      const offReq = cliApi.onSecretApprovalRequest((request) => {
        enqueue(normalizeIncomingApproval(request, 'cli-vault'))
      })
      if (typeof offReq === 'function') {
        cleanups.push(offReq)
      }
      const offRes = cliApi.onSecretApprovalResolved?.((payload) => {
        removeById(extractResolvedId(payload))
      })
      if (typeof offRes === 'function') {
        cleanups.push(offRes)
      }
    } else if (policyApi) {
      if (policyApi.listPendingApprovals) {
        void policyApi
          .listPendingApprovals()
          .then((items) => {
            if (mounted && Array.isArray(items)) {
              for (const raw of items) {
                enqueue(normalizeIncomingApproval(raw, 'policy'))
              }
            }
          })
          .catch(() => {})
      }
      const offReq = policyApi.onApprovalRequested?.((request) => {
        enqueue(normalizeIncomingApproval(request, 'policy'))
      })
      if (typeof offReq === 'function') {
        cleanups.push(offReq)
      }
      const offRes = policyApi.onApprovalResolved?.((payload) => {
        removeById(extractResolvedId(payload))
      })
      if (typeof offRes === 'function') {
        cleanups.push(offRes)
      }
    }

    return () => {
      mounted = false
      for (const off of cleanups) {
        off()
      }
    }
  }, [])

  const current = queue[0] ?? null
  const isBusy = current !== null && submittingId === current.id

  const handleRespond = useCallback(
    async (
      decision: 'allow' | 'always-allow' | 'deny',
      event?: MouseEvent<HTMLButtonElement>
    ): Promise<void> => {
      if (!current || isBusy) {
        return
      }
      const allowed = decision !== 'deny'
      if (allowed && event && !event.isTrusted) {
        setError('Authorization requires a direct human click.')
        return
      }
      setError(null)
      setSubmittingId(current.id)
      try {
        if (current.source === 'cli-vault' && window.api?.cliVault?.respondApproval) {
          const respond = window.api.cliVault.respondApproval as (args: {
            id: string
            allowed: boolean
            alwaysAllow?: boolean
          }) => Promise<boolean>
          await respond({
            id: current.id,
            allowed,
            ...(decision === 'always-allow' ? { alwaysAllow: true } : {})
          })
        } else {
          const policyApi = getPolicyFallbackApi()
          if (policyApi?.resolveApproval) {
            await policyApi.resolveApproval({
              approvalId: current.id,
              resolution:
                decision === 'always-allow'
                  ? 'allow-always-project'
                  : allowed
                    ? 'allow-once'
                    : 'deny'
            })
          } else {
            throw new Error('Approval response bridge is unavailable.')
          }
        }
        setQueue((prev) => prev.filter((item) => item.id !== current.id))
      } catch (err) {
        if (!allowed) {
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
    if (!current) {
      return
    }
    setError(null)
    const expiresAtMs = current.expiresAtMs ?? Date.now() + APPROVAL_TIMEOUT_SECS * 1000
    const tick = (): void => {
      const next = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000))
      setRemainingSecs(next)
      if (next <= 0) {
        setQueue((prev) => prev.filter((item) => item.id !== current.id))
        if (current.source === 'cli-vault') {
          void window.api?.cliVault
            ?.respondApproval?.({ id: current.id, allowed: false })
            .catch(() => {})
        } else {
          void getPolicyFallbackApi()
            ?.resolveApproval?.({ approvalId: current.id, resolution: 'deny' })
            .catch(() => {})
        }
      }
    }
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [current?.id, current?.expiresAtMs, current?.source])

  if (!current) {
    return null
  }

  const parsed = parseApprovalDetail(current.detail)
  const isCliRequest = Boolean(parsed.command)
  const isExpired = remainingSecs <= 0
  const canAuthorize = !isBusy && !isExpired
  const profileOrScope = parsed.profile
    ? { label: 'Profile', value: parsed.profile }
    : parsed.scope
      ? { label: 'Scope', value: parsed.scope }
      : null
  const HeaderIcon = isCliRequest ? Terminal : ShieldCheck

  return (
    <div
      className="harpia-approval-backdrop-motion fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-4 backdrop-blur-[2px]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="harpia-secret-auth-title"
      aria-describedby="harpia-secret-auth-summary"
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
                id="harpia-secret-auth-title"
                className="truncate text-sm font-semibold text-foreground"
              >
                {current.title}
              </h2>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                Requested by{' '}
                <span className="font-mono text-foreground/90">
                  {parsed.profile ?? 'CLI Vault'}
                </span>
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

        <div className="scrollbar-sleek max-h-[min(62vh,520px)] space-y-4 overflow-y-auto px-5 py-4 text-sm">
          <div className="rounded-lg border border-border bg-background/85 p-3.5">
            <div className="text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
              {isCliRequest ? 'CLI Request' : 'Protected Action'}
            </div>
            <div
              id="harpia-secret-auth-summary"
              className="mt-1.5 text-sm leading-snug font-medium text-foreground"
            >
              {current.message}
            </div>
          </div>

          {profileOrScope ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/85 px-3.5 py-2.5">
              <span className="text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                {profileOrScope.label}
              </span>
              <span className="font-mono text-xs text-foreground">{profileOrScope.value}</span>
            </div>
          ) : null}

          {parsed.secrets.length > 0 ? (
            <div className="space-y-2 rounded-lg border border-border bg-background/85 p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                <KeyRound className="size-3.5" aria-hidden="true" />
                <span>Sealed secrets ({parsed.secrets.length})</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {parsed.secrets.map((name) => (
                  <span
                    key={name}
                    className="rounded-md border border-border bg-card px-2 py-0.5 font-mono text-xs text-foreground"
                  >
                    {name}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {parsed.command ? (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                <Terminal className="size-3.5" aria-hidden="true" />
                <span>Command</span>
              </div>
              <pre className="scrollbar-sleek max-h-40 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">
                {parsed.command}
              </pre>
            </div>
          ) : null}

          {parsed.notes.length > 0 ? (
            <div className="space-y-1 rounded-lg border border-border/80 bg-background/60 px-3.5 py-2.5 text-xs text-muted-foreground">
              {parsed.notes.map((note, idx) => (
                <p key={idx}>{note}</p>
              ))}
            </div>
          ) : null}

          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <UserCheck className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>
              Only a direct human click here can authorize. Click Deny or wait for the timer to
              reject.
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

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-background/40 px-5 py-3.5">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleRespond('deny')}
            className="rounded-md border border-border bg-background px-3.5 py-2 text-xs font-medium text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50 motion-safe:transition-colors"
          >
            {current.denyLabel || 'Deny'}
          </button>
          {current.canAlwaysAllow ? (
            <button
              type="button"
              disabled={!canAuthorize}
              onClick={(e) => void handleRespond('always-allow', e)}
              className="rounded-md border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] px-3.5 py-2 text-xs font-medium text-[var(--harpia-rust-ink)] outline-none hover:bg-[var(--harpia-rust-soft)]/80 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-colors"
            >
              Always allow
            </button>
          ) : null}
          <button
            type="button"
            disabled={!canAuthorize}
            onClick={(e) => void handleRespond('allow', e)}
            className="rounded-md bg-[var(--harpia-rust-fill)] px-4 py-2 text-xs font-semibold text-white outline-none hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:cursor-not-allowed disabled:opacity-45 motion-safe:transition-[background-color,transform] motion-safe:duration-150 motion-safe:active:scale-[0.98] motion-reduce:active:scale-100"
          >
            {isBusy
              ? 'Authorizing...'
              : isExpired
                ? 'Request expired'
                : current.allowLabel || 'Yes, I authorize CLI'}
          </button>
        </div>
      </div>
    </div>
  )
}
