import { describe, expect, it } from 'vitest'
import { computeRemainingHoldMs } from './skeleton'

describe('computeRemainingHoldMs', () => {
  it('returns 0 when loader was never shown', () => {
    expect(computeRemainingHoldMs(null, 1000, 300)).toBe(0)
  })

  it('returns remaining hold duration when shown recently', () => {
    expect(computeRemainingHoldMs(1000, 1120, 300)).toBe(180)
  })

  it('clamps to 0 once minimum visible duration has elapsed', () => {
    expect(computeRemainingHoldMs(1000, 1450, 300)).toBe(0)
  })

  it('handles clock skew safely without returning more than minVisibleMs', () => {
    expect(computeRemainingHoldMs(1200, 1000, 300)).toBe(300)
  })
})
