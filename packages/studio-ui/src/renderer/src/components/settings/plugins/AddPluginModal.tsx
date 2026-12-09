import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ChevronRight, FolderGit2, FolderOpen, Globe, Loader2, X } from 'lucide-react'
import { cn } from '@/lib/class-names'

type AddPluginModalProps = {
  open: boolean
  busy: boolean
  error: string | null
  onClearError: () => void
  onClose: () => void
  onAddRepo: (location: string) => Promise<boolean>
}

type SourceOption = 'git' | 'local'

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function AddPluginModal({
  open,
  busy,
  error,
  onClearError,
  onClose,
  onAddRepo
}: AddPluginModalProps): React.JSX.Element | null {
  const [selected, setSelected] = useState<SourceOption>('git')
  const [gitLocation, setGitLocation] = useState('')
  const [localLocation, setLocalLocation] = useState('')
  const panelRef = useRef<HTMLDivElement>(null)
  const gitInputRef = useRef<HTMLInputElement>(null)
  const localInputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  // Capture trigger focus on open, restore on close, and reset transient state.
  useEffect(() => {
    if (open) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      setSelected('git')
      setGitLocation('')
      setLocalLocation('')
      return
    }
    const prev = previousFocusRef.current
    previousFocusRef.current = null
    if (prev && prev.isConnected) {
      prev.focus()
    }
  }, [open])

  // Focus active input when switching between Git and Local cards.
  useEffect(() => {
    if (!open) return
    const target = selected === 'git' ? gitInputRef.current : localInputRef.current
    target?.focus()
  }, [open, selected])

  // Escape to close + focus trap inside modal panel.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        onClearError()
        onClose()
        return
      }
      if (e.key === 'Tab' && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !panelRef.current.contains(document.activeElement)
          ) {
            e.preventDefault()
            last.focus()
          }
        } else if (
          document.activeElement === last ||
          !panelRef.current.contains(document.activeElement)
        ) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClearError, onClose, open])

  if (!open) return null

  const handleClose = () => {
    if (busy) return
    onClearError()
    onClose()
  }

  const handleSelectOption = (next: SourceOption) => {
    if (busy) return
    if (error) onClearError()
    setSelected(next)
  }

  const handleSubmit = async (e: FormEvent, rawValue: string) => {
    e.preventDefault()
    const trimmed = rawValue.trim()
    if (!trimmed || busy) return
    const ok = await onAddRepo(trimmed)
    if (ok) {
      setGitLocation('')
      setLocalLocation('')
      onClose()
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-plugin-modal-title"
      aria-describedby="add-plugin-modal-subtitle"
      className="harpia-approval-backdrop-motion fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          handleClose()
        }
      }}
    >
      <div
        ref={panelRef}
        className="harpia-approval-modal-motion w-full max-w-[500px] rounded-xl border border-border bg-card shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
          <div className="space-y-0.5">
            <h2 id="add-plugin-modal-title" className="text-[15px] font-semibold text-foreground">
              Add plugins
            </h2>
            <p id="add-plugin-modal-subtitle" className="text-xs text-muted-foreground">
              Choose where your plugins come from.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleClose}
            aria-label="Close modal"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-transparent text-muted-foreground outline-none motion-safe:transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        {/* Focused Sheet: 3 vertical source cards */}
        <div className="space-y-2 px-5 pb-5">
          {/* Card 1: Git repository */}
          <div
            className={cn(
              'overflow-hidden rounded-lg border bg-background/80 motion-safe:transition-colors',
              selected === 'git' ? 'border-harpia-rust-ring' : 'border-border'
            )}
          >
            <button
              type="button"
              disabled={busy}
              aria-expanded={selected === 'git'}
              aria-controls="add-plugin-git-panel"
              onClick={() => handleSelectOption('git')}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-harpia-rust-ring disabled:opacity-60"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-harpia-rust-ink">
                  <FolderGit2 className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-foreground">Git repository</div>
                  <div className="text-[11px] text-muted-foreground">
                    GitHub, GitLab, or any Git URL
                  </div>
                </div>
              </div>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                  selected === 'git' && 'rotate-90 text-foreground'
                )}
              />
            </button>

            {selected === 'git' ? (
              <form
                id="add-plugin-git-panel"
                onSubmit={(e) => void handleSubmit(e, gitLocation)}
                className="space-y-3 border-t border-border/70 px-3.5 pb-3.5 pt-3"
              >
                <input
                  ref={gitInputRef}
                  type="text"
                  value={gitLocation}
                  aria-label="Git repository URL"
                  aria-describedby="add-plugin-git-hint"
                  aria-invalid={Boolean(error)}
                  onChange={(e) => {
                    setGitLocation(e.target.value)
                    if (error) onClearError()
                  }}
                  placeholder="github:owner/repo or https://github.com/owner/plugins.git"
                  className="h-9 w-full rounded-md border border-border bg-card px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-harpia-rust-ring focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                />

                {error ? (
                  <div
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {error}
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2">
                  <span id="add-plugin-git-hint" className="text-[11px] text-muted-foreground">
                    Clones into Harpia cache. Sync anytime.
                  </span>
                  <button
                    type="submit"
                    disabled={!gitLocation.trim() || busy}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                  >
                    {busy ? (
                      <Loader2
                        className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span>{busy ? 'Cloning…' : 'Clone & add'}</span>
                  </button>
                </div>
              </form>
            ) : null}
          </div>

          {/* Card 2: Local folder */}
          <div
            className={cn(
              'overflow-hidden rounded-lg border bg-background/80 motion-safe:transition-colors',
              selected === 'local' ? 'border-harpia-rust-ring' : 'border-border'
            )}
          >
            <button
              type="button"
              disabled={busy}
              aria-expanded={selected === 'local'}
              aria-controls="add-plugin-local-panel"
              onClick={() => handleSelectOption('local')}
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-harpia-rust-ring disabled:opacity-60"
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-harpia-rust-ink">
                  <FolderOpen className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold text-foreground">Local folder</div>
                  <div className="text-[11px] text-muted-foreground">
                    Link an existing folder on this machine
                  </div>
                </div>
              </div>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                  selected === 'local' && 'rotate-90 text-foreground'
                )}
              />
            </button>

            {selected === 'local' ? (
              <form
                id="add-plugin-local-panel"
                onSubmit={(e) => void handleSubmit(e, localLocation)}
                className="space-y-3 border-t border-border/70 px-3.5 pb-3.5 pt-3"
              >
                <input
                  ref={localInputRef}
                  type="text"
                  value={localLocation}
                  aria-label="Local plugin folder path"
                  aria-describedby="add-plugin-local-hint"
                  aria-invalid={Boolean(error)}
                  onChange={(e) => {
                    setLocalLocation(e.target.value)
                    if (error) onClearError()
                  }}
                  placeholder="~/repos/my-plugins"
                  className="h-9 w-full rounded-md border border-border bg-card px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-harpia-rust-ring focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                />

                {error ? (
                  <div
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {error}
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2">
                  <span id="add-plugin-local-hint" className="text-[11px] text-muted-foreground">
                    Never modified or deleted.
                  </span>
                  <button
                    type="submit"
                    disabled={!localLocation.trim() || busy}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                  >
                    {busy ? (
                      <Loader2
                        className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span>{busy ? 'Linking…' : 'Link folder'}</span>
                  </button>
                </div>
              </form>
            ) : null}
          </div>

          {/* Card 3: Harpia Directory (Coming soon) */}
          <div className="rounded-lg border border-border bg-background/50 px-3.5 py-3 opacity-75">
            <div className="flex items-center gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground">
                <Globe className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-semibold text-foreground">
                    Harpia Directory
                  </span>
                  <span className="rounded-md border border-harpia-rust-ring bg-harpia-rust-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-harpia-rust-ink">
                    Coming soon
                  </span>
                </div>
                <div className="text-[11px] text-muted-foreground">
                  Community plugins at getharpia.dev/plugins
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
