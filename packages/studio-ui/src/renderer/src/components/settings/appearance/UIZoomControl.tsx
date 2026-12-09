import { useEffect, useState, useCallback } from 'react'
import { Minus, Plus } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { Button } from '../../ui/button'
import { applyUIZoom } from '@/app-shell/chrome/ui-zoom'
import {
  INTERFACE_SCALE_PRESETS,
  UI_ZOOM_STEP as ZOOM_STEP,
  UI_ZOOM_MIN as ZOOM_MIN,
  UI_ZOOM_MAX as ZOOM_MAX,
  matchInterfaceScalePreset,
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

  const applyZoom = useCallback((level: number) => {
    const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, level))
    applyUIZoom(clamped)
    setZoomLevel(clamped)
    void window.api.ui.set({ uiZoomLevel: clamped })
  }, [])

  const percent = zoomLevelToPercent(zoomLevel)
  const matchedPreset = matchInterfaceScalePreset(percent)

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div
        role="radiogroup"
        aria-label={t('settings.appearance.interfaceScale.label', 'Interface scale')}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
          e.preventDefault()
          const currentIndex = matchedPreset ? INTERFACE_SCALE_PRESETS.indexOf(matchedPreset) : 0
          const delta = e.key === 'ArrowRight' ? 1 : -1
          const nextIndex = (currentIndex + delta + INTERFACE_SCALE_PRESETS.length) % INTERFACE_SCALE_PRESETS.length
          applyZoom(zoomLevelFromPercent(INTERFACE_SCALE_PRESETS[nextIndex]))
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
              onClick={() => applyZoom(zoomLevelFromPercent(preset))}
              className={cn(
                'min-h-7 rounded-md px-2.5 py-1 text-xs font-medium tabular-nums outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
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
      <div className="inline-flex items-center gap-1">
        <Button
          variant="outline"
          size="icon-sm"
          onClick={() => applyZoom(zoomLevel - ZOOM_STEP)}
          disabled={zoomLevel <= ZOOM_MIN}
          aria-label={t('settings.appearance.uiZoom.zoomOut', 'Zoom out')}
        >
          <Minus aria-hidden="true" className="size-3.5" />
        </Button>
        {matchedPreset === null ? (
          <span className="min-w-12 text-center text-xs font-medium tabular-nums text-foreground">
            {percent}%
          </span>
        ) : null}
        <Button
          variant="outline"
          size="icon-sm"
          onClick={() => applyZoom(zoomLevel + ZOOM_STEP)}
          disabled={zoomLevel >= ZOOM_MAX}
          aria-label={t('settings.appearance.uiZoom.zoomIn', 'Zoom in')}
        >
          <Plus aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}
