import { describe, expect, it } from 'vitest'
import {
  INTERFACE_SCALE_PRESETS,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  matchInterfaceScalePreset,
  stepUIZoomLevel,
  uiZoomFactorFromLevel,
  zoomLevelFromPercent,
  zoomLevelToPercent
} from './ui-zoom-level'

describe('ui-zoom-level interface scale presets', () => {
  it('round-trips all Interface Scale presets (100%, 125%, 150%, 200%) accurately', () => {
    expect(INTERFACE_SCALE_PRESETS).toEqual([100, 125, 150, 200])

    for (const preset of INTERFACE_SCALE_PRESETS) {
      const level = zoomLevelFromPercent(preset)
      expect(level).toBeGreaterThanOrEqual(UI_ZOOM_MIN)
      expect(level).toBeLessThanOrEqual(UI_ZOOM_MAX)
      expect(zoomLevelToPercent(level)).toBe(preset)
      expect(matchInterfaceScalePreset(zoomLevelToPercent(level))).toBe(preset)
    }

    expect(zoomLevelFromPercent(100)).toBe(0)
    expect(uiZoomFactorFromLevel(zoomLevelFromPercent(200))).toBeCloseTo(2.0, 5)
  })

  it('clamps extreme percentages and returns null for non-preset custom zoom percentages', () => {
    expect(zoomLevelFromPercent(10)).toBeGreaterThanOrEqual(UI_ZOOM_MIN)
    expect(zoomLevelFromPercent(999)).toBeLessThanOrEqual(UI_ZOOM_MAX)
    expect(matchInterfaceScalePreset(112)).toBeNull()
    expect(matchInterfaceScalePreset(175)).toBeNull()
    expect(matchInterfaceScalePreset(124)).toBe(125)
  })

  it('steps zoom within bounds and resets cleanly to 0', () => {
    expect(stepUIZoomLevel(0, 'in')).toBe(0.5)
    expect(stepUIZoomLevel(0, 'out')).toBe(-0.5)
    expect(stepUIZoomLevel(UI_ZOOM_MAX, 'in')).toBe(UI_ZOOM_MAX)
    expect(stepUIZoomLevel(UI_ZOOM_MIN, 'out')).toBe(UI_ZOOM_MIN)
    expect(stepUIZoomLevel(3.5, 'reset')).toBe(0)
  })
})
