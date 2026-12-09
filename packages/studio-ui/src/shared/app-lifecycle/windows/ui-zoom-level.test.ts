import { describe, expect, it } from 'vitest'
import {
  INTERFACE_SCALE_MAX,
  INTERFACE_SCALE_MIN,
  INTERFACE_SCALE_PRESETS,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  matchInterfaceScalePreset,
  snapInterfaceScalePercent,
  stepInterfaceScalePercent,
  stepUIZoomLevel,
  uiZoomFactorFromLevel,
  zoomLevelFromPercent,
  zoomLevelToPercent
} from './ui-zoom-level'

describe('ui-zoom-level interface scale presets', () => {
  it('round-trips all Interface Scale presets (90%, 100%, 110%, 125%, 150%, 200%) accurately', () => {
    expect(INTERFACE_SCALE_PRESETS).toEqual([90, 100, 110, 125, 150, 200])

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

  it('snaps arbitrary percentages to crisp 5% steps within safe bounds (75%..200%)', () => {
    expect(snapInterfaceScalePercent(109)).toBe(110)
    expect(snapInterfaceScalePercent(107)).toBe(105)
    expect(snapInterfaceScalePercent(115)).toBe(115)
    expect(snapInterfaceScalePercent(10)).toBe(INTERFACE_SCALE_MIN)
    expect(snapInterfaceScalePercent(999)).toBe(INTERFACE_SCALE_MAX)

    expect(stepInterfaceScalePercent(100, 'in')).toBe(105)
    expect(stepInterfaceScalePercent(105, 'in')).toBe(110)
    expect(stepInterfaceScalePercent(100, 'out')).toBe(95)
    expect(stepInterfaceScalePercent(135, 'reset')).toBe(100)
  })

  it('clamps extreme percentages and returns null for non-preset custom zoom percentages', () => {
    expect(zoomLevelFromPercent(10)).toBeGreaterThanOrEqual(UI_ZOOM_MIN)
    expect(zoomLevelFromPercent(999)).toBeLessThanOrEqual(UI_ZOOM_MAX)
    expect(matchInterfaceScalePreset(115)).toBeNull()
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
