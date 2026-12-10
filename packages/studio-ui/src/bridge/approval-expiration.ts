/**
 * Returns true when an approval RPC error indicates the request is already
 * finalized on the backend (expired, denied, approved, or gone), meaning the
 * modal should close immediately instead of trapping the user.
 */
export function isTerminalApprovalError(err: unknown): boolean {
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    message.includes('already expired') ||
    message.includes('already denied') ||
    message.includes('already approved') ||
    message.includes('already resolved') ||
    message.includes('not found') ||
    message.includes('unknown approval')
  )
}

export function computeRemainingApprovalSecs(expiresAtMs: number, nowMs = Date.now()): number {
  return Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000))
}
