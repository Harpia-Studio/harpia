import { useState, type MouseEvent } from 'react'
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, Terminal, UserCheck } from 'lucide-react'

export type HumanAuthorizationKind = 'secret-entry' | 'cli-execution' | 'protected-action'

export type HumanAuthorizationSecretSpec = {
  name: string
  scope: string
}

export type HumanAuthorizationModalProps = {
  kind: HumanAuthorizationKind
  title: string
  requester: string
  queueCount: number
  remainingSecs: number
  summary: string
  method?: string
  payloadHash?: string
  profileOrScope?: { label: string; value: string } | null
  sealedSecrets?: string[]
  command?: string | null
  notes?: string[]
  secretSpec?: HumanAuthorizationSecretSpec | null
  secretValue?: string
  onSecretValueChange?: (value: string) => void
  denyLabel?: string
  authorizeLabel?: string
  submitting: boolean
  error?: string | null
  onDeny: () => void
  onAuthorize: (event: MouseEvent<HTMLButtonElement>) => void
}

export function inferAuthorizationKind(
  method: string,
  hasSecretSpec: boolean
): HumanAuthorizationKind {
  if (hasSecretSpec) return 'secret-entry'
  const normalized = method.toLowerCase()
  if (
    normalized.startsWith('vault.cli.') ||
    normalized.startsWith('cli.') ||
    normalized.startsWith('terminal.')
  ) {
    return 'cli-execution'
  }
  return 'protected-action'
}

export function HumanAuthorizationModal({
  kind,
  title,
  requester,
  queueCount,
  remainingSecs,
  summary,
  method,
  payloadHash,
  profileOrScope,
  sealedSecrets,
  command,
  notes,
  secretSpec,
  secretValue = '',
  onSecretValueChange,
  denyLabel = 'Deny',
  authorizeLabel,
  submitting,
  error,
  onDeny,
  onAuthorize
}: HumanAuthorizationModalProps): React.JSX.Element {
  const [showSecret, setShowSecret] = useState(false)
  const isSecretEntry = kind === 'secret-entry' && Boolean(secretSpec)
  const isExpired = remainingSecs <= 0
  const canAuthorize =
    !submitting && !isExpired && (!isSecretEntry || secretValue.length > 0)

  const resolvedAuthorizeLabel =
    authorizeLabel ??
    (isSecretEntry
      ? 'Seal Secret & Authorize'
      : kind === 'cli-execution'
        ? 'Yes, I authorize CLI'
        : 'Yes, I authorize')

  const HeaderIcon =
    kind === 'secret-entry'
      ? KeyRound
      : kind === 'cli-execution'
        ? Terminal
        : ShieldCheck

  return (
    <div
      className="harpia-approval-backdrop-motion fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-4 backdrop-blur-[2px]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="harpia-human-auth-title"
      aria-describedby="harpia-human-auth-summary"
      onMouseDown={(event) => {
        // Clicking outside must never dismiss a human authorization modal.
        if (event.target === event.currentTarget) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
    >
      <div className="harpia-approval-dialog-motion w-full max-w-lg overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-2xl">
        {/* Header: intentionally no X close button; resolves only via Deny, Authorize, or 90s timeout. */}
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
                {queueCount > 1 ? ` · 1 of ${queueCount} pending` : ''}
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

        {/* Body */}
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
              {summary}
            </div>
            {method || payloadHash ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-muted-foreground">
                {method ? <span>method: {method}</span> : null}
                {payloadHash ? <span>sha256: {payloadHash.slice(0, 12)}</span> : null}
              </div>
            ) : null}
          </div>

          {profileOrScope ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/85 px-3.5 py-2.5">
              <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {profileOrScope.label}
              </span>
              <span className="font-mono text-xs text-foreground">{profileOrScope.value}</span>
            </div>
          ) : null}

          {sealedSecrets && sealedSecrets.length > 0 ? (
            <div className="space-y-2 rounded-lg border border-border bg-background/85 p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                <KeyRound className="size-3.5" aria-hidden="true" />
                <span>Sealed secrets ({sealedSecrets.length})</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {sealedSecrets.map((name) => (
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

          {command ? (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                <Terminal className="size-3.5" aria-hidden="true" />
                <span>Command</span>
              </div>
              <pre className="max-h-40 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground scrollbar-sleek">
                {command}
              </pre>
            </div>
          ) : null}

          {notes && notes.length > 0 ? (
            <div className="space-y-1 rounded-lg border border-border/80 bg-background/60 px-3.5 py-2.5 text-xs text-muted-foreground">
              {notes.map((note, idx) => (
                <p key={idx}>{note}</p>
              ))}
            </div>
          ) : null}

          {isSecretEntry && secretSpec ? (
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
                <span className="font-mono text-foreground">{secretSpec.name}</span> ·{' '}
                {secretSpec.scope} scope). AI agents can{' '}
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
                    onChange={(e) => onSecretValueChange?.(e.target.value)}
                    placeholder={`Enter value for ${secretSpec.name}`}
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

        {/* Footer */}
        <div className="flex items-center justify-end gap-2.5 border-t border-border bg-background/40 px-5 py-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={onDeny}
            className="rounded-md border border-border bg-background px-3.5 py-2 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
          >
            {denyLabel}
          </button>
          <button
            type="button"
            disabled={!canAuthorize}
            onClick={onAuthorize}
            className="rounded-md bg-[var(--harpia-rust-fill)] px-4 py-2 text-xs font-semibold text-white outline-none motion-safe:transition-[background-color,transform] motion-safe:duration-150 hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] motion-safe:active:scale-[0.98] motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {submitting
              ? 'Authorizing...'
              : isExpired
                ? 'Request expired'
                : resolvedAuthorizeLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
