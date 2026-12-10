import { uiHostZoomFactorFromLevel } from '../../../../shared/app-lifecycle/windows/ui-zoom-level'

const isMac = navigator.userAgent.includes('Mac')

/** Mirror UI zoom for fixed-DIP CSS compensation, including main.css traffic-light padding. */
const UI_ZOOM_FACTOR_CSS_VAR = '--ui-zoom-factor'

/** Effective physical scale applied to this renderer's CSS pixels. */
export function getUIZoomFactor(): number {
  return uiHostZoomFactorFromLevel(window.api?.ui?.getZoomLevel?.() ?? 0)
}

/** Convert window DIP to CSS pixels for exact native-sized boxes, such as emulated guest viewports. */
export function windowDipToCssPx(dip: number): number {
  return dip / getUIZoomFactor()
}

function publishZoomFactor(zoomFactor: number): void {
  document.documentElement.style.setProperty(UI_ZOOM_FACTOR_CSS_VAR, String(zoomFactor))
  if (isMac) {
    window.api.ui.syncTrafficLights(zoomFactor)
  }
}

/** Update host zoom, compensating CSS and native macOS traffic-light positioning together. */
export function applyUIZoom(level: number): void {
  window.api.ui.setZoomLevel(level)
  publishZoomFactor(uiHostZoomFactorFromLevel(level))
}

/** Sync host zoom and CSS variable after startup hydration restores the persisted zoom level. */
export function syncZoomCSSVar(): void {
  const level = window.api?.ui?.getZoomLevel?.() ?? 0
  window.api?.ui?.setZoomLevel?.(level)
  publishZoomFactor(uiHostZoomFactorFromLevel(level))
}
