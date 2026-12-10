import React, { useMemo, useState } from 'react'
import { ExternalLink, ScrollText } from 'lucide-react'
import logo from '../../../../../../resources/logo.svg'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import { openHelpLink } from './help-link-open'

export const HARPIA_CHANGELOG_URL = 'https://getharpia.dev/changelog'

type ChangeKind = 'new' | 'improved' | 'fixed'
type ChangeFilter = 'all' | ChangeKind

type ChangelogEntry = {
  kind: ChangeKind
  title: string
  detail: string
}

type ChangelogRelease = {
  version: string
  date: string
  headline: string
  summary: string
  entries: ChangelogEntry[]
}

const HARPIA_CHANGELOG_RELEASES: ChangelogRelease[] = [
  {
    version: 'v0.1.0-dev',
    date: 'December 2026',
    headline: 'Graphite Settings, Custom HEX Themes, CLI & MCP Control',
    summary:
      'A calmer Graphite surface palette, collapsible Settings sidebar, full interface scaling, and native CLI/MCP agent control with live approvals.',
    entries: [
      {
        kind: 'new',
        title: 'Harpia Theme Studio & offline share codes',
        detail:
          'Switch between 5 Dark presets, 4 Light presets, System sync, or build a custom HEX palette with live WCAG contrast checks and offline HARPIA-THEME-V1 share codes.'
      },
      {
        kind: 'new',
        title: 'Interface Scale (100% to 200%)',
        detail:
          'Scale the entire desktop and web workspace cleanly across high-DPI and ultrawide monitors with instant zoom controls.'
      },
      {
        kind: 'new',
        title: 'Harpia CLI & MCP server with live approvals',
        detail:
          'Run harpia CLI and MCP tools against local workspaces with policy tiers, an interactive approval overlay, and live audit logs in Settings.'
      },
      {
        kind: 'new',
        title: 'Local Telemetry & Logs & Metrics pane',
        detail:
          'Inspect buffered backend/frontend logs, slow Git operations, and process metrics directly inside Settings with automatic secret redaction.'
      },
      {
        kind: 'improved',
        title: 'Focused Accordion Settings & native desktop frame',
        detail:
          'Replaced horizontal sub-tabs with a single-open collapsible sidebar, dedicated Settings and Profile rail buttons, and curved native window corners.'
      },
      {
        kind: 'improved',
        title: 'Faster cold boot via vendor chunk splitting',
        detail:
          'Decoupled Monaco Editor and xterm helpers from the initial boot bundle for noticeably quicker startup.'
      },
      {
        kind: 'fixed',
        title: 'AI Provider Accounts resilience',
        detail:
          'Guarded missing provider snapshots in AccountsPane so switching providers never crashes Settings.'
      }
    ]
  },
  {
    version: 'v0.1.0-alpha',
    date: 'November 2026',
    headline: 'Core Rust + Tauri v2 Agent Development Environment',
    summary:
      'Parallel Git worktree orchestration, native PTY terminals, Sealed CLI Vault, and shared Desktop + Remote Web architecture.',
    entries: [
      {
        kind: 'new',
        title: 'Multi-agent Git worktree orchestration',
        detail:
          'Run Claude Code, Codex, Gemini CLI, and Antigravity side-by-side in isolated worktrees with admission-pooled Git operations.'
      },
      {
        kind: 'new',
        title: 'Sealed CLI Vault & OS Secret Shield',
        detail:
          'Invoke authenticated cloud CLIs and scoped secrets in memory without exposing raw credentials to agents.'
      },
      {
        kind: 'new',
        title: 'Headless Remote Server (harpia serve)',
        detail:
          'Access the same React Studio UI from desktop or browser over authenticated HTTP/WebSocket transport.'
      }
    ]
  }
]

const KIND_STYLES: Record<ChangeKind, { label: string; className: string }> = {
  new: {
    label: 'New',
    className:
      'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
  },
  improved: {
    label: 'Improved',
    className: 'border-border bg-muted/70 text-foreground/85'
  },
  fixed: {
    label: 'Fixed',
    className: 'border-border bg-background/70 text-muted-foreground'
  }
}

const FILTER_OPTIONS: { id: ChangeFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'new', label: 'New' },
  { id: 'improved', label: 'Improved' },
  { id: 'fixed', label: 'Fixed' }
]

export function HarpiaChangelogDialog({
  open,
  onOpenChange
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [filter, setFilter] = useState<ChangeFilter>('all')

  const filteredReleases = useMemo(
    () =>
      HARPIA_CHANGELOG_RELEASES.map((release) => ({
        ...release,
        entries:
          filter === 'all'
            ? release.entries
            : release.entries.filter((entry) => entry.kind === filter)
      })).filter((release) => release.entries.length > 0),
    [filter]
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="grid max-h-[min(740px,calc(100vh-3rem))] w-[min(680px,calc(100vw-2rem))] max-w-none grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl border-border bg-card p-0 sm:max-w-none">
        <DialogHeader className="flex-row items-start justify-between gap-4 border-b border-border px-6 py-4 text-left">
          <div className="flex min-w-0 items-start gap-3">
            <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background">
              <img src={logo} alt="" aria-hidden="true" className="size-4 object-contain" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle className="text-base font-semibold tracking-tight text-foreground">
                  {t('harpia.changelog.title', 'Changelog')}
                </DialogTitle>
                <span className="rounded-md border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--harpia-rust-ink)]">
                  {HARPIA_CHANGELOG_RELEASES[0]?.version}
                </span>
              </div>
              <DialogDescription className="mt-0.5 text-xs text-muted-foreground">
                {t(
                  'harpia.changelog.subtitle',
                  'Releases, workflow upgrades, and fixes shipping in Harpia Studio.'
                )}
              </DialogDescription>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => openHelpLink(HARPIA_CHANGELOG_URL)}
            className="mr-6 shrink-0 gap-1.5 rounded-md text-xs text-muted-foreground hover:text-foreground"
          >
            <span>getharpia.dev/changelog</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </Button>
        </DialogHeader>

        <div
          role="group"
          aria-label={t('harpia.changelog.filterLabel', 'Filter changelog entries')}
          className="flex items-center gap-1.5 border-b border-border/70 bg-background/40 px-6 py-2.5"
        >
          {FILTER_OPTIONS.map((option) => {
            const active = filter === option.id
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(option.id)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
                  active
                    ? 'bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)] ring-1 ring-[var(--harpia-rust-ring)]'
                    : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground'
                )}
              >
                {option.label}
              </button>
            )
          })}
        </div>

        <div className="min-h-0 overflow-y-auto px-6 py-5 scrollbar-sleek">
          <div className="space-y-6">
            {filteredReleases.map((release) => (
              <section
                key={release.version}
                aria-label={`${release.version}: ${release.headline}`}
                className="rounded-lg border border-border/80 bg-background/55 p-4"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/60 pb-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-foreground">
                        {release.version}
                      </span>
                      <span className="text-xs text-muted-foreground">{release.date}</span>
                    </div>
                    <h3 className="mt-1 text-sm font-semibold text-foreground">
                      {release.headline}
                    </h3>
                  </div>
                </div>
                <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
                  {release.summary}
                </p>
                <ul className="mt-3.5 space-y-2.5">
                  {release.entries.map((entry) => {
                    const badge = KIND_STYLES[entry.kind]
                    return (
                      <li
                        key={`${release.version}-${entry.title}`}
                        className="flex items-start gap-2.5 text-xs"
                      >
                        <span
                          className={cn(
                            'mt-0.5 inline-flex w-16 shrink-0 justify-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
                            badge.className
                          )}
                        >
                          {badge.label}
                        </span>
                        <div className="min-w-0 leading-relaxed">
                          <span className="font-medium text-foreground">{entry.title}</span>
                          <span className="text-muted-foreground"> · {entry.detail}</span>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </section>
            ))}
          </div>
        </div>

        <DialogFooter className="flex-row items-center justify-between border-t border-border px-6 py-3">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ScrollText className="size-3.5" aria-hidden="true" />
            <span>Harpia Studio · Open Source ADE</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="rounded-md"
            onClick={() => onOpenChange(false)}
          >
            {t('common.close', 'Close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
