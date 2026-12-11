import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ApprovalRequestRecord } from '@harpia/protocol'
import {
  APPROVAL_FOCUS_COOLDOWN_MS,
  canSubmitApprovalDecision,
  enqueueApprovalFifo,
  isTrustedApprovalEvent
} from './StudioApprovalOverlay'

function makeApproval(id: string, overrides?: Partial<ApprovalRequestRecord>): ApprovalRequestRecord {
  return {
    id,
    method: 'vault.cli.run',
    tier: 'require_human_approval',
    callerKind: 'agent_cli',
    callerAgent: 'claude',
    callerSessionId: 'sess-1',
    summary: `Request ${id}`,
    payloadSha256: 'abc123def456',
    requiresStrong2fa: false,
    challengeCode: null,
    createdAtMs: 1000,
    expiresAtMs: Date.now() + 60_000,
    status: 'pending',
    resolutionReason: null,
    secretFillSpec: null,
    ...overrides
  }
}

describe('P-SEC-04 Approval overlay & dialog anti-clickjacking and 2FA security', () => {
  it('enqueues incoming approval requests in strict FIFO order without hijacking queue[0]', () => {
    const first = makeApproval('apr-1')
    const second = makeApproval('apr-2')
    const third = makeApproval('apr-3')

    const q1 = enqueueApprovalFifo([], first)
    const q2 = enqueueApprovalFifo(q1, second)
    const q3 = enqueueApprovalFifo(q2, third)
    const qDup = enqueueApprovalFifo(q3, second)

    expect(q2.map((r) => r.id)).toEqual(['apr-1', 'apr-2'])
    expect(q3.map((r) => r.id)).toEqual(['apr-1', 'apr-2', 'apr-3'])
    expect(qDup.map((r) => r.id)).toEqual(['apr-1', 'apr-2', 'apr-3'])
  })

  it('rejects untrusted or missing click events (fail-closed isTrusted check)', () => {
    expect(isTrustedApprovalEvent(undefined)).toBe(false)
    expect(isTrustedApprovalEvent(null)).toBe(false)
    expect(isTrustedApprovalEvent({})).toBe(false)
    expect(isTrustedApprovalEvent({ isTrusted: false })).toBe(false)
    expect(isTrustedApprovalEvent({ isTrusted: true })).toBe(true)
  })

  it('enforces focus cooldown, expiration, and manual Strong-2FA challenge entry', () => {
    expect(APPROVAL_FOCUS_COOLDOWN_MS).toBeGreaterThanOrEqual(400)

    // Blocked during anti-clickjacking focus cooldown
    expect(
      canSubmitApprovalDecision({
        submitting: false,
        remainingSecs: 60,
        cooldownActive: true,
        requiresStrong2fa: false,
        expectedChallengeCode: null,
        confirmationCodeInput: '',
        hasSecretSpec: false,
        secretValue: ''
      })
    ).toBe(false)

    // Blocked when expired
    expect(
      canSubmitApprovalDecision({
        submitting: false,
        remainingSecs: 0,
        cooldownActive: false,
        requiresStrong2fa: false,
        expectedChallengeCode: null,
        confirmationCodeInput: '',
        hasSecretSpec: false,
        secretValue: ''
      })
    ).toBe(false)

    // Strong 2FA blocked when user has not typed the code or typed wrong code
    expect(
      canSubmitApprovalDecision({
        submitting: false,
        remainingSecs: 60,
        cooldownActive: false,
        requiresStrong2fa: true,
        expectedChallengeCode: '482913',
        confirmationCodeInput: '',
        hasSecretSpec: false,
        secretValue: ''
      })
    ).toBe(false)

    expect(
      canSubmitApprovalDecision({
        submitting: false,
        remainingSecs: 60,
        cooldownActive: false,
        requiresStrong2fa: true,
        expectedChallengeCode: '482913',
        confirmationCodeInput: '000000',
        hasSecretSpec: false,
        secretValue: ''
      })
    ).toBe(false)

    // Strong 2FA blocked if challenge code has not yet loaded from human-only RPC
    expect(
      canSubmitApprovalDecision({
        submitting: false,
        remainingSecs: 60,
        cooldownActive: false,
        requiresStrong2fa: true,
        expectedChallengeCode: null,
        confirmationCodeInput: '482913',
        hasSecretSpec: false,
        secretValue: ''
      })
    ).toBe(false)

    // Enabled only once cooldown elapsed and human typed the exact verification code
    expect(
      canSubmitApprovalDecision({
        submitting: false,
        remainingSecs: 60,
        cooldownActive: false,
        requiresStrong2fa: true,
        expectedChallengeCode: '482913',
        confirmationCodeInput: '482913',
        hasSecretSpec: false,
        secretValue: ''
      })
    ).toBe(true)
  })

  it('prevents regressions: no challengeCode auto-fill, no prepend hijack, and no unclosable dialogs', () => {
    const overlaySrc = fs.readFileSync(path.resolve(__dirname, './StudioApprovalOverlay.tsx'), 'utf8')
    expect(overlaySrc).not.toContain('confirmationCode:\n            request.requiresStrong2fa && approve ? (request.challengeCode')
    expect(overlaySrc).not.toContain('[rec, ...prev]')
    expect(overlaySrc).toContain('enqueueApprovalFifo')
    expect(overlaySrc).toContain('isTrustedApprovalEvent')

    const policyDialogSrc = fs.readFileSync(
      path.resolve(
        __dirname,
        '../renderer/src/components/settings/agent-policy/AgentPolicyApprovalDialog.tsx'
      ),
      'utf8'
    )
    expect(policyDialogSrc).toContain('isTrustedApprovalEvent')
    expect(policyDialogSrc).not.toContain('onOpenChange={() => undefined}')
    expect(policyDialogSrc).toContain('canDismissDirectly')

    const sudoDialogSrc = fs.readFileSync(
      path.resolve(
        __dirname,
        '../renderer/src/components/settings/secrets-vault/ManagedSudoApprovalDialog.tsx'
      ),
      'utf8'
    )
    expect(sudoDialogSrc).toContain('isTrustedApprovalEvent')
    expect(sudoDialogSrc).not.toContain('onOpenChange={() => undefined}')
    expect(sudoDialogSrc).toContain('canDismissDirectly')
  })
})
