import type {
  FolderCreationPhase,
  PendingFolderCreation
} from '@/lib/workspace/creation/pending-folder-creation'
import {
  startAgentStep,
  type WorktreeSetupStep,
  type WorktreeSetupStepId
} from './worktree-setup-steps'

type FolderSetupStepEntry = Pick<
  PendingFolderCreation,
  'status' | 'phase' | 'indeterminate' | 'phaseLog' | 'startedAt' | 'progress' | 'chatHandedOffAt'
>

const PHASE_STEPS: readonly { phase: FolderCreationPhase; id: WorktreeSetupStepId }[] = [
  { phase: 'creating-folder', id: 'create-folder' },
  { phase: 'creating-worktrees', id: 'create-worktrees' },
  { phase: 'running-setup', id: 'setup' }
]

function step(
  id: WorktreeSetupStepId,
  state: WorktreeSetupStep['state'],
  elapsedMs: number | null,
  count?: WorktreeSetupStep['count']
): WorktreeSetupStep {
  return { id, state, elapsedMs, percent: null, ...(count ? { count } : {}) }
}

/** Checklist rows of a pending multi-repo chat: folder, one worktree per project, setup, then the agent. */
export function deriveFolderSetupSteps(
  entry: FolderSetupStepEntry,
  now: number
): WorktreeSetupStep[] {
  const handedOffAt = entry.chatHandedOffAt
  // A failure after the workspace exists belongs to the agent row, not to a creation step.
  const failed = entry.status === 'error' && handedOffAt === undefined
  if (entry.indeterminate) {
    return [
      step(
        'setup',
        handedOffAt !== undefined ? 'done' : failed ? 'failed' : 'running',
        handedOffAt !== undefined
          ? handedOffAt - entry.startedAt
          : failed
            ? null
            : now - entry.startedAt
      ),
      startAgentStep(entry, now)
    ]
  }
  const log = entry.phaseLog ?? []
  const entered = log.filter((record) => PHASE_STEPS.some(({ phase }) => phase === record.phase))
  // Before the first phase event main is already creating the folder, so that row runs from the start.
  const lastIndex = Math.max(
    0,
    PHASE_STEPS.findIndex(({ phase }) => phase === entered.at(-1)?.phase)
  )
  const steps = PHASE_STEPS.map(({ phase, id }, index): WorktreeSetupStep => {
    const at = entered.findIndex((record) => record.phase === phase)
    const startedAt = at === -1 ? (index === 0 ? entry.startedAt : null) : entered[at].at
    if (startedAt === null || index > lastIndex) {
      return step(id, 'pending', null)
    }
    const count =
      phase === 'creating-worktrees' && entry.progress
        ? {
            current: Math.min(entry.progress.done + 1, entry.progress.total),
            total: entry.progress.total
          }
        : undefined
    const endedAt = entered[at + 1]?.at ?? handedOffAt
    if (index < lastIndex || endedAt !== undefined) {
      return step(id, 'done', (endedAt ?? now) - startedAt)
    }
    return failed ? step(id, 'failed', null, count) : step(id, 'running', now - startedAt, count)
  })
  return [...steps, startAgentStep(entry, now)]
}
