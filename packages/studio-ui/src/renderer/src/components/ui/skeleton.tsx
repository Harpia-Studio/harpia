import { useEffect, useRef, useState } from 'react'
import { cn } from '../../lib/class-names'

type SkeletonProps = {
  className?: string
}

/**
 * Neutral, GPU-composited skeleton block that adapts to Graphite, Dark, Light, and Custom themes.
 * Uses transform-only shimmer sweep and falls back to a calm static fill under prefers-reduced-motion.
 */
export function Skeleton({ className }: SkeletonProps): React.JSX.Element {
  return <span aria-hidden="true" className={cn('harpia-skeleton block rounded-md', className)} />
}

type TopProgressBarProps = {
  active: boolean
  label?: string
  className?: string
}

/**
 * Ultra-thin 2px indeterminate Rust progress bar for non-blocking background refreshes and chunk loads.
 */
export function TopProgressBar({
  active,
  label = 'Loading',
  className
}: TopProgressBarProps): React.JSX.Element | null {
  if (!active) {
    return null
  }
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-busy="true"
      className={cn('harpia-top-loader-track pointer-events-none', className)}
    >
      <div className="harpia-top-loader-bar" />
    </div>
  )
}

export type DelayedLoadingState = {
  visible: boolean
  shownAtMs: number | null
}

/**
 * Pure state transition helper for anti-flicker loading indicators:
 * - Waits `delayMs` before showing so fast responses (<150ms) never flash.
 * - Once shown, stays visible for at least `minVisibleMs` so skeletons never blink for 1 frame.
 */
export function computeRemainingHoldMs(
  shownAtMs: number | null,
  nowMs: number,
  minVisibleMs: number
): number {
  if (shownAtMs === null) {
    return 0
  }
  const elapsed = Math.max(0, nowMs - shownAtMs)
  return Math.max(0, minVisibleMs - elapsed)
}

/**
 * Anti-flicker loading hook (Motion Invariant #8):
 * suppresses spinners/skeletons for fast loads (<delayMs) and holds for minVisibleMs once revealed.
 */
export function useDelayedLoading(
  active: boolean,
  delayMs = 150,
  minVisibleMs = 300
): boolean {
  const [visible, setVisible] = useState(false)
  const shownAtRef = useRef<number | null>(null)

  useEffect(() => {
    if (active) {
      if (visible) {
        return
      }
      const timer = window.setTimeout(() => {
        shownAtRef.current = Date.now()
        setVisible(true)
      }, delayMs)
      return () => window.clearTimeout(timer)
    }

    if (!visible) {
      shownAtRef.current = null
      return
    }

    const remaining = computeRemainingHoldMs(shownAtRef.current, Date.now(), minVisibleMs)
    if (remaining === 0) {
      shownAtRef.current = null
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => {
      shownAtRef.current = null
      setVisible(false)
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [active, delayMs, minVisibleMs, visible])

  return visible
}
