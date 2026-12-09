import { useEffect, useState, useCallback } from 'react'
import { Minus, Plus, RotateCcw } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { applyUIZoom } from '@/app-shell/chrome/ui-zoom'
import {
  INTERFACE_SCALE_MAX,
  INTERFACE_SCALE_MIN,
  INTERFACE_SCALE_PRESETS,
  INTERFACE_SCALE_STEP,
  matchInterfaceScalePreset,
  snapInterfaceScalePercent,
  stepInterfaceScalePercent,
  zoomLevelFromPercent,
  zoomLevelToPercent
} from '../../../../../shared/app-lifecycle/windows/ui-zoom-level'
import { useTranslate } from '@/i18n/use-translate'

export function UIZoomControl(): React.JSX.Element {
  const t = useTranslate()
  const [zoomLevel, setZoomLevel] = useState(() => window.api.ui.getZoomLevel())

  useEffect(() => {
    return window.api.ui.onTerminalZoom(() => {
      setZoomLevel(window.api.ui.getZoomLevel())
    })
  }, [])

  const applyPercent = useCallback((rawPercent: number) => {
    const snapped = snapInterfaceScalePercent(rawPercent)
    const level = zoomLevelFromPercent(snapped)
    applyUIZoom(level)
    setZoomLevel(level)
    void window.api.ui.set({ uiZoomLevel: level })
  }, [])

  const percent = snapInterfaceScalePercent(zoomLevelToPercent(zoomLevel))
  const matchedPreset = matchInterfaceScalePreset(percent)

  return (
    <div className="space-y-2.5">
      {/* Quick presets */}
      <div
        role="radiogroup"
        aria-label={t('settings.appearance.interfaceScale.label', 'Interface scale')}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
          e.preventDefault()
          const currentIndex = matchedPreset ? INTERFACE_SCALE_PRESETS.indexOf(matchedPreset) : 0
          const delta = e.key === 'ArrowRight' ? 1 : -1
          const nextIndex =
            (currentIndex + delta + INTERFACE_SCALE_PRESETS.length) %
            INTERFACE_SCALE_PRESETS.length
          applyPercent(INTERFACE_SCALE_PRESETS[nextIndex])
          const radios = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')
          radios[nextIndex]?.focus()
        }}
        className="inline-flex max-w-full flex-wrap items-center rounded-lg border border-border bg-muted/60 p-0.5"
      >
        {INTERFACE_SCALE_PRESETS.map((preset, index) => {
          const active = matchedPreset === preset
          const tabIndex = active || (matchedPreset === null && index === 0) ? 0 : -1
          return (
            <button
              key={preset}
              type="button"
              role="radio"
              tabIndex={tabIndex}
              aria-checked={active}
              onClick={() => applyPercent(preset)}
              className={cn(
                'min-h-7 rounded-md px-2.5 py-1 text-xs font-medium tabular-nums outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust-ring motion-reduce:transition-none',
                active
                  ? 'bg-harpia-rust-soft text-foreground ring-1 ring-harpia-rust-ring'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {preset}%
            </button>
          )
        })}
      </div>

      {/* Fine dynamic control in clean 5% steps (80% to 200%) */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => applyPercent(stepInterfaceScalePercent(percent, 'out'))}
          disabled={percent <= INTERFACE_SCALE_MIN}
          aria-label={t('settings.appearance.uiZoom.zoomOut', 'Decrease scale by 5%')}
          className="inline-flex size-8 items-center justify-center rounded-md border border-border bg-card text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-40"
        >
          <Minus aria-hidden="true" className="size-3.5" />
        </button>

        <input
          type="range"
          min={INTERFACE_SCALE_MIN}
          max={INTERFACE_SCALE_MAX}
          step={INTERFACE_SCALE_STEP}
          value={percent}
          aria-label={t('settings.appearance.interfaceScale.slider', 'Fine interface scale')}
          aria-valuetext={`${percent}%`}
          onChange={(e) => applyPercent(Number(e.target.value))}
          className="h-1.5 w-36 cursor-pointer appearance-none rounded-full bg-muted accent-[var(--harpia-rust)] outline-none focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
        />

        <button
          type="button"
          onClick={() => applyPercent(stepInterfaceScalePercent(percent, 'in'))}
          disabled={percent >= INTERFACE_SCALE_MAX}
          aria-label={t('settings.appearance.uiZoom.zoomIn', 'Increase scale by 5%')}
          className="inline-flex size-8 items-center justify-center rounded-md border border-border bg-card text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-40"
        >
          <Plus aria-hidden="true" className="size-3.5" />
        </button>

        <span
          className={cn(
            'inline-flex h-8 min-w-14 items-center justify-center rounded-md border px-2 font-mono text-xs font-semibold tabular-nums',
            matchedPreset === null
              ? 'border-harpia-rust-ring bg-harpia-rust-soft text-harpia-rust-ink'
              : 'border-border bg-background text-foreground'
          )}
        >
          {percent}%
        </span>

        {percent !== 100 ? (
          <button
            type="button"
            onClick={() => applyPercent(100)}
            aria-label={t('settings.appearance.interfaceScale.reset', 'Reset scale to 100%')}
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-muted-foreground outline-none motion-safe:transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
          >
            <RotateCcw aria-hidden="true" className="size-3" />
            <span>Reset</span>
          </button>
        ) : null}
      </div>

      <p className="text-[11px] text-muted-foreground">
        Snaps to clean 5% steps ({INTERFACE_SCALE_MIN}% to {INTERFACE_SCALE_MAX}%) so text and
        borders stay sharp.
      </p>
    </div>
  )
}
