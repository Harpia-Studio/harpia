/** Chromium's zoom-level base: one level step multiplies rendered size by this. */
export const UI_ZOOM_BASE = 1.2

export const UI_ZOOM_STEP = 0.5
export const UI_ZOOM_MIN = -3
export const UI_ZOOM_MAX = 5

export const INTERFACE_SCALE_PRESETS = [100, 125, 150, 200] as const
export type InterfaceScalePercent = (typeof INTERFACE_SCALE_PRESETS)[number]

export type UIZoomDirection = 'in' | 'out' | 'reset'

export function stepUIZoomLevel(current: number, direction: UIZoomDirection): number {
  if (direction === 'reset') {
    return 0
  }
  const next = direction === 'in' ? current + UI_ZOOM_STEP : current - UI_ZOOM_STEP
  return Math.max(UI_ZOOM_MIN, Math.min(UI_ZOOM_MAX, next))
}

/** CSS pixels × zoom factor = window DIP; convert for traffic lights, OS cursor positions and guest viewports. */
export function uiZoomFactorFromLevel(level: number): number {
  return UI_ZOOM_BASE ** level
}

export function zoomLevelToPercent(level: number): number {
  return Math.round(100 * uiZoomFactorFromLevel(level))
}

export function zoomLevelFromPercent(percent: number): number {
  const clamped = Math.max(50, Math.min(250, percent))
  if (clamped === 100) {
    return 0
  }
  const raw = Math.log(clamped / 100) / Math.log(UI_ZOOM_BASE)
  return Math.max(UI_ZOOM_MIN, Math.min(UI_ZOOM_MAX, raw))
}

export function matchInterfaceScalePreset(percent: number): InterfaceScalePercent | null {
  for (const preset of INTERFACE_SCALE_PRESETS) {
    if (Math.abs(percent - preset) <= 2) {
      return preset
    }
  }
  return null
}
