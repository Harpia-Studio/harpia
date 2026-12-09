import { useState } from 'react'
import { Check, GitBranch } from 'lucide-react'

export interface HarpiaDevMeta {
  channel: 'prod' | 'preview' | 'dev'
  branch: string | null
  commit: string | null
  worktree: string | null
  slot: number
  port: number
}

declare const __HARPIA_DEV_META__: HarpiaDevMeta | undefined

export function getHarpiaDevMeta(): HarpiaDevMeta | null {
  try {
    if (typeof __HARPIA_DEV_META__ !== 'undefined' && __HARPIA_DEV_META__) {
      return __HARPIA_DEV_META__
    }
  } catch {
    // Defined at build time by apps/desktop/vite.config.ts
  }
  return null
}

/**
 * Always-visible top header pill in Dev / Preview builds showing the exact
 * Git branch, short commit, worktree name, and parallel instance slot so
 * developers running multiple Harpia Dev windows side-by-side can tell them
 * apart at a glance. Never rendered in production builds.
 */
export function DevInstanceHeaderBadge(): React.JSX.Element | null {
  const meta = getHarpiaDevMeta()
  const [copied, setCopied] = useState(false)

  if (!meta || meta.channel === 'prod') {
    return null
  }

  const branchLabel = meta.branch ?? meta.worktree ?? meta.channel
  const commitLabel = meta.commit ? `@${meta.commit}` : ''
  const slotLabel = meta.slot > 1 ? `#${meta.slot}` : ''
  const copyValue = [branchLabel, commitLabel, slotLabel, `(${meta.worktree ?? 'dev'}:${meta.port})`]
    .filter(Boolean)
    .join(' ')

  const handleCopy = (): void => {
    void navigator.clipboard
      ?.writeText(copyValue)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => {})
  }

  return (
    <div
      className="pointer-events-none fixed top-0 z-[110] flex items-center"
      style={{
        right: 'calc(var(--window-controls-width, 138px) + 10px)',
        height: 'var(--app-header-height, 36px)'
      }}
    >
      <button
        type="button"
        onClick={handleCopy}
        title={`Harpia ${meta.channel.toUpperCase()} | Branch: ${branchLabel}${commitLabel ? ` (${meta.commit})` : ''} | Worktree: ${meta.worktree ?? '-'} | Instance #${meta.slot} | Port: ${meta.port} (click to copy)`}
        className="pointer-events-auto inline-flex max-w-[340px] items-center gap-1.5 rounded-md border border-[#D9531E]/45 bg-[#0F1115]/92 px-2 py-0.5 font-mono text-[11px] leading-tight text-zinc-200 shadow-sm backdrop-blur-sm transition-colors hover:border-[#D9531E] hover:text-white"
      >
        <span className="rounded bg-[#D9531E] px-1 py-[1px] text-[9px] font-bold uppercase tracking-wider text-white">
          {meta.channel}
        </span>
        <GitBranch className="size-3 shrink-0 text-[#ff8a5b]" />
        <span className="truncate font-semibold text-white">{branchLabel}</span>
        {meta.commit ? (
          <span className="shrink-0 text-zinc-400">@{meta.commit}</span>
        ) : null}
        {meta.slot > 1 ? (
          <span className="shrink-0 rounded bg-amber-500/20 px-1 py-[1px] text-[10px] font-semibold text-amber-300">
            #{meta.slot}
          </span>
        ) : null}
        {copied ? <Check className="size-3 shrink-0 text-emerald-400" /> : null}
      </button>
    </div>
  )
}
