import { describe, expect, it } from 'vitest'
import { computeRemainingApprovalSecs, isTerminalApprovalError } from './approval-expiration'

describe('approval-expiration', () => {
  it('detects backend expired and already-resolved approval errors as terminal', () => {
    expect(
      isTerminalApprovalError(new Error("approval request 'apr-123' is already Expired"))
    ).toBe(true)
    expect(isTerminalApprovalError("approval request 'apr-123' is already Denied")).toBe(true)
    expect(isTerminalApprovalError('approval request not found')).toBe(true)
    expect(isTerminalApprovalError(new Error('network timeout'))).toBe(false)
  })

  it('clamps remaining seconds to 0 once expiresAtMs has passed', () => {
    expect(computeRemainingApprovalSecs(10_000, 10_000)).toBe(0)
    expect(computeRemainingApprovalSecs(10_000, 12_500)).toBe(0)
    expect(computeRemainingApprovalSecs(15_200, 10_000)).toBe(6)
  })
})
