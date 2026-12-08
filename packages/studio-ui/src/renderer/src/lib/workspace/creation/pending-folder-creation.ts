import type { AgentLaunchInputViews } from '../../../../../shared/agent-launch/choices/agent-launch-choices'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { AgentLaunchRoute } from '@/lib/agent-session/launch/routing/agent-launch-routing'
import type { NativeChatComposerDraftImage } from '@/components/native-chat/drafts/native-chat-composer-draft-storage'
import type { AgentJournalSkillRef } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'

/** What the multi-repo create is doing; the first four mirror main's `folderWorkspaceCreate:progress` phases. */
export type FolderCreationPhase =
  | 'preparing'
  | 'creating-folder'
  | 'creating-worktrees'
  | 'running-setup'
  | 'starting-agent'

/** The message a pending chat took before the workspace existed; the chat launch sends it as its first message. */
export type HeldFolderChat = {
  message: string
  attachments: readonly NativeChatComposerDraftImage[]
  skills: readonly AgentJournalSkillRef[] | undefined
}

/** Session-only intent of one multi-repo workspace create, kept so Retry re-runs exactly what was submitted. */
export type RepoWorkspaceCreationRequest = {
  kind: 'repo-workspace'
  projectGroupId: string
  /** The projects given a worktree; never empty, and the first one places the pending row in the sidebar. */
  repoIds: readonly [string, ...string[]]
  name: string
  agent: TuiAgent | null
  /** Renderer-owned route captured at submit; a retry never re-resolves it. */
  agentLaunchRoute?: AgentLaunchRoute
  executionHostId?: ExecutionHostId
  quickPrompt: string
  promptDelivery?: 'draft' | 'auto-submit'
  launchInputs?: AgentLaunchInputViews
  runtimeEnvironmentId: string | null
  /** Runs one attempt of the create and its activation; it reads the held chat input once the workspace exists. */
  run: (creationId: string) => Promise<void>
}

/** Session-only status of a multi-repo workspace create; vanishes on reload while the created workspace reconciles normally. */
export type PendingFolderCreation = {
  creationId: string
  status: 'creating' | 'error'
  phase: FolderCreationPhase
  startedAt: number
  /** Remote runtimes emit no phase events: one indeterminate spinner instead of a stalled checklist. */
  indeterminate: boolean
  /** The row shows in the sidebar only while this is set (or on error); activation of the surface is separate. */
  loaderVisible: boolean
  error?: string
  /** Projects with a worktree so far; set while `phase` is `creating-worktrees`. */
  progress?: { done: number; total: number }
  phaseLog?: readonly { phase: FolderCreationPhase; at: number }[]
  /** Known once main created the folder workspace record. */
  folderWorkspaceId?: string
  /** Set at handoff: the workspace whose chat replaces the pending one. */
  worktreeId?: string
  heldChatMessage?: string
  heldChatAttachments?: readonly NativeChatComposerDraftImage[]
  heldChatSkills?: readonly AgentJournalSkillRef[]
  chatInputHandedOff?: boolean
  chatHandedOffAt?: number
  /** Options picked in the pending composer; they win over the submitted ones at launch. */
  chatSessionOptions?: Readonly<Record<string, string>>
  request: RepoWorkspaceCreationRequest
}

// Host and client clocks differ for a remote create, so a match may predate the attempt by this much.
const CLOCK_SKEW_MS = 60_000

/**
 * True when a listed workspace is the one this create made. A remote host sends no progress, so its
 * id is unknown until the reply: the group, the name and the creation time identify it meanwhile.
 */
export function isWorkspaceOfFolderCreation(
  workspace: { id: string; projectGroupId: string; name: string; createdAt: number },
  entry: Pick<PendingFolderCreation, 'folderWorkspaceId' | 'request' | 'startedAt'>
): boolean {
  if (entry.folderWorkspaceId !== undefined) {
    return workspace.id === entry.folderWorkspaceId
  }
  return (
    workspace.projectGroupId === entry.request.projectGroupId &&
    workspace.name === entry.request.name &&
    workspace.createdAt >= entry.startedAt - CLOCK_SKEW_MS
  )
}

/** True when this create ends in a native chat, so its pending surface is the chat itself. */
export function folderCreationOpensNativeChat(
  entry: Pick<PendingFolderCreation, 'request'>
): boolean {
  return entry.request.agentLaunchRoute === 'structured-native-chat' && entry.request.agent !== null
}

/** The first message this create's chat will send: one sent while pending, else the composer's auto-submit prompt. */
export function folderCreationHeldMessage(
  entry: Pick<PendingFolderCreation, 'heldChatMessage' | 'request'>
): string | null {
  if (entry.heldChatMessage !== undefined) {
    return entry.heldChatMessage
  }
  const { quickPrompt, promptDelivery } = entry.request
  return promptDelivery !== 'draft' && quickPrompt.trim() ? quickPrompt : null
}

export function heldFolderChatOf(
  entry: Pick<PendingFolderCreation, 'heldChatMessage' | 'heldChatAttachments' | 'heldChatSkills'>
): HeldFolderChat | null {
  return entry.heldChatMessage === undefined
    ? null
    : {
        message: entry.heldChatMessage,
        attachments: entry.heldChatAttachments ?? [],
        skills: entry.heldChatSkills
      }
}

/** Share in-progress copy between the sidebar row, the panel and the chat; callers handle errors. */
export function folderCreationProgressLabel(
  entry: Pick<PendingFolderCreation, 'phase' | 'indeterminate' | 'progress'>,
  t: Translate = translate
): string {
  if (entry.indeterminate) {
    return t('auto.lib.pendingFolderCreation.settingUp', 'Setting up your workspace…')
  }
  switch (entry.phase) {
    case 'preparing':
      return t('auto.lib.pendingFolderCreation.preparing', 'Preparing workspace…')
    case 'creating-folder':
      return t('auto.lib.pendingFolderCreation.creatingFolder', 'Creating workspace folder…')
    case 'creating-worktrees': {
      const total = entry.progress?.total ?? 0
      const current = Math.min((entry.progress?.done ?? 0) + 1, total)
      return total === 0
        ? t('auto.lib.pendingFolderCreation.creatingWorktreesPlain', 'Creating worktrees…')
        : t(
            'auto.lib.pendingFolderCreation.creatingWorktrees',
            'Creating worktrees {{current}}/{{total}}…',
            { current, total }
          )
    }
    case 'running-setup':
      return t('auto.lib.pendingFolderCreation.runningSetup', 'Running setup…')
    case 'starting-agent':
      return t('auto.lib.pendingFolderCreation.startingAgent', 'Opening chat…')
  }
}
