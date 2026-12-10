/** Chromium's zoom-level base: one level step multiplies rendered size by this. */
export const UI_ZOOM_BASE = 1.2

/**
 * Physical WebView scale multiplier at logical 100% (`level = 0`).
 * Calibrated so logical 100% matches the previous 110% comfort scale,
 * while letting users scale down to 80% (0.88x) or up to 200% (2.20x).
 */
export const UI_BASELINE_SCALE_MULTIPLIER = 1.1

export const UI_ZOOM_STEP = 0.5
export const UI_ZOOM_MIN = -3
export const UI_ZOOM_MAX = 5

export const INTERFACE_SCALE_MIN = 80
export const INTERFACE_SCALE_MAX = 200
export const INTERFACE_SCALE_STEP = 5

export const INTERFACE_SCALE_PRESETS = [80, 90, 100, 110, 125, 150, 200] as const
export type InterfaceScalePercent = (typeof INTERFACE_SCALE_PRESETS)[number]

export type UIZoomDirection = 'in' | 'out' | 'reset'

/** Clamp and snap any percentage to clean 5% multiples (80%..200%) to prevent subpixel blur and broken borders. */
export function snapInterfaceScalePercent(percent: number): number {
  const clamped = Math.max(INTERFACE_SCALE_MIN, Math.min(INTERFACE_SCALE_MAX, percent))
  return Math.round(clamped / INTERFACE_SCALE_STEP) * INTERFACE_SCALE_STEP
}

export function stepInterfaceScalePercent(
  currentPercent: number,
  direction: UIZoomDirection
): number {
  if (direction === 'reset') {
    return 100
  }
  const snapped = snapInterfaceScalePercent(currentPercent)
  const delta = direction === 'in' ? INTERFACE_SCALE_STEP : -INTERFACE_SCALE_STEP
  return snapInterfaceScalePercent(snapped + delta)
}

export function stepUIZoomLevel(current: number, direction: UIZoomDirection): number {
  if (direction === 'reset') {
    return 0
  }
  const next = direction === 'in' ? current + UI_ZOOM_STEP : current - UI_ZOOM_STEP
  return Math.max(UI_ZOOM_MIN, Math.min(UI_ZOOM_MAX, next))
}

/** Logical user scale factor relative to 100% (`level = 0` -> `1.0`). */
export function uiZoomFactorFromLevel(level: number): number {
  return UI_ZOOM_BASE ** level
}

/**
 * Effective physical WebView zoom factor applied to the host window
 * (`CSS pixels × host zoom factor = window DIP`).
 */
export function uiHostZoomFactorFromLevel(level: number): number {
  const raw = uiZoomFactorFromLevel(level) * UI_BASELINE_SCALE_MULTIPLIER
  const clamped = Math.max(0.5, Math.min(2.5, raw))
  return Math.round(clamped * 100) / 100
}

export function zoomLevelToPercent(level: number): number {
  return Math.round(100 * uiZoomFactorFromLevel(level))
}

export function zoomLevelFromPercent(percent: number): number {
  const clamped = Math.max(INTERFACE_SCALE_MIN, Math.min(INTERFACE_SCALE_MAX, percent))
  if (clamped === 100) {
    return 0
  }
  const raw = Math.log(clamped / 100) / Math.log(UI_ZOOM_BASE)
  return Math.max(UI_ZOOM_MIN, Math.min(UI_ZOOM_MAX, raw))
}

export function matchInterfaceScalePreset(percent: number): InterfaceScalePercent | null {
  for (const preset of INTERFACE_SCALE_PRESETS) {
    if (Math.abs(percent - preset) <= 1) {
      return preset
    }
  }
  return null
}
