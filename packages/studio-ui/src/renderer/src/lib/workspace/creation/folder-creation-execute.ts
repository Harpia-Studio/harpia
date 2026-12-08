import { toast } from 'sonner'
import { reviewSetupTrustMismatch } from '@/store/slices/worktrees/create/created-worktree-setup-trust'
import { projectGroupHookTrustKey } from '../../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import { folderWorkspaceToWorktree } from '../../../../../shared/folder-workspaces/folder-workspace-worktree'
import { folderWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { FolderWorkspaceCreateResult } from '../../../../../shared/folder-workspaces/folder-workspace-create'
import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { buildAgentStartupPlan } from '../../../../../shared/agent-launch/startup/tui-agent-startup'
import { useAppStore } from '@/store/index'
import { activateAndRevealFolderWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { ensureAgentStartupInTerminal } from '@/lib/workspace/creation/new-workspace'
import { seedNativeChatLaunchDraftForAgentTab } from '@/lib/agent-session/launch/prompt/agent-launch-prompt-delivery'
import { beginStructuredAgentSessionProvisionalLaunch } from '@/lib/agent-session/structured-agent-session-provisional-tab'
import {
  adoptAgentSessionLaunchVerdict,
  type AgentSessionLaunchPlan
} from '@/lib/agent-session/launch/routing/agent-session-launch-plan'
import type { WorktreeStartupPayload } from '@/lib/workspace/creation/worktree-startup-payload'
import { pendingCreationChatDraftScopeKey } from '@/lib/workspace/creation/pending-worktree-creation'
import type { HeldFolderChat } from '@/lib/workspace/creation/pending-folder-creation'
import { keepHeldMessage } from '@/lib/workspace/creation/folder-creation-settle'
import {
  captureNativeChatStagedInput,
  hasNativeChatStagedFiles
} from '@/components/native-chat/drafts/native-chat-draft-attachment-staging'

/** Everything the post-create tail needs, fixed at submit so a retry or a late result decides the same way. */
export type FolderWorkspaceTailContext = {
  projectGroup: ProjectGroup
  quickAgent: TuiAgent | null
  startupPlan: ReturnType<typeof buildAgentStartupPlan> | null
  startup: WorktreeStartupPayload | undefined
  plan: AgentSessionLaunchPlan | null
  hostStartsTerminal: boolean
  agentArgs: string | null | undefined
  launchDraftPrompt: string | null
  runtimeEnvironmentId: string | null
  /** True when the surface that asked for this create no longer wants its activation. */
  isCancelled: () => boolean
}

type FinishOptions = {
  /** Runs once the result is known, before the workspace is revealed (the awaited path closes its modal here). */
  beforeActivate?: () => void
  /** Pending-creation id and the chat input it held; set only for a background create. */
  pending?: {
    creationId: string
    held: HeldFolderChat | null
    chatSessionOptions?: Readonly<Record<string, string>>
  }
  /** Runs once the workspace is revealed or the launch ended without revealing it; safe to call twice. */
  onDone?: () => void
}

/** The held first message (and picks) replace what the composer submitted; the launch route stays as decided. */
function planWithHeldInput(
  plan: AgentSessionLaunchPlan,
  creationId: string,
  held: HeldFolderChat | null,
  chatSessionOptions: Readonly<Record<string, string>> | undefined
): { plan: AgentSessionLaunchPlan; release: () => void } {
  const { begin: _begin, launch: _launch, ...verdict } = plan
  const options = chatSessionOptions
    ? { chatLaunchOptions: { ...verdict.chatLaunchOptions, ...chatSessionOptions } }
    : {}
  if (!held) {
    return { plan: adoptAgentSessionLaunchVerdict({ ...verdict, ...options }), release: () => {} }
  }
  const attachments = held.attachments.map(({ path, connectionId }) => ({
    path,
    previewUri: '',
    ...(connectionId ? { connectionId } : {})
  }))
  const sourceScope = pendingCreationChatDraftScopeKey(creationId)
  const prepareInput = captureNativeChatStagedInput(sourceScope, {
    text: held.message,
    attachments
  })
  return {
    plan: adoptAgentSessionLaunchVerdict({
      ...verdict,
      ...options,
      prompt: held.message,
      promptDelivery: 'auto-submit',
      promptAttachments: attachments,
      promptSkills: held.skills,
      ...(hasNativeChatStagedFiles(sourceScope)
        ? {
            preparePrompt: async (sessionId, target) =>
              prepareInput.prepare(
                { text: held.message, attachments, skills: held.skills },
                {
                  sessionId,
                  runtimeEnvironmentId: target.kind === 'environment' ? target.environmentId : null
                }
              )
          }
        : {})
    }),
    release: () => prepareInput.release()
  }
}

/** Reviews trust, reveals the created workspace and starts its agent, as the awaited composer path always did. */
export function finishFolderWorkspaceCreate(
  ctx: FolderWorkspaceTailContext,
  result: FolderWorkspaceCreateResult,
  options: FinishOptions = {}
): void {
  const {
    projectGroup,
    quickAgent,
    startupPlan,
    startup,
    hostStartsTerminal,
    runtimeEnvironmentId
  } = ctx
  const workspace = result.folderWorkspace
  reviewSetupTrustMismatch(
    useAppStore.getState,
    projectGroupHookTrustKey(projectGroup),
    getRepoExecutionHostId(projectGroup),
    { ...result, worktree: folderWorkspaceToWorktree(workspace) },
    runtimeEnvironmentId
      ? { kind: 'environment', environmentId: runtimeEnvironmentId }
      : { kind: 'local' }
  )
  const launchFailed = ctx.isCancelled()
  const structuredLaunch = ctx.plan?.route === 'structured-native-chat'
  if (result.warning) {
    toast.warning(result.warning)
  }
  options.beforeActivate?.()
  try {
    const activationHolder: {
      value: ReturnType<typeof activateAndRevealFolderWorkspace>
    } = { value: false }
    const revealWorkspace = (): boolean => {
      activationHolder.value = activateAndRevealFolderWorkspace(workspace.id, {
        agent: launchFailed ? null : quickAgent,
        ...(!launchFailed && !structuredLaunch && !hostStartsTerminal && startup
          ? { startup }
          : {}),
        ...(result.setup ? { setup: result.setup } : {}),
        backendStartupTerminalSpawned: result.startupTerminal?.spawned === true,
        ...(!launchFailed && structuredLaunch ? { providesInitialSurface: true } : {}),
        runtimeEnvironmentId
      })
      options.onDone?.()
      return activationHolder.value !== false
    }
    if (!launchFailed && ctx.plan && structuredLaunch) {
      const pending = options.pending
      const launchPlan = pending
        ? planWithHeldInput(ctx.plan, pending.creationId, pending.held, pending.chatSessionOptions)
        : { plan: ctx.plan, release: () => {} }
      const launch = beginStructuredAgentSessionProvisionalLaunch({
        plan: launchPlan.plan,
        hooks: {},
        declinedTerminal: { agentArgs: ctx.agentArgs },
        target: { worktreeId: folderWorkspaceKey(workspace.id) },
        beforeOpen: revealWorkspace
      })
      void launch?.promptDeliveryResult?.then(launchPlan.release)
      if (launch) {
        void launch.settlement.then(options.onDone, options.onDone)
      } else {
        // No chat will open: show the workspace anyway and hand the held message back instead of dropping it.
        revealWorkspace()
        launchPlan.release()
        keepHeldMessage(pending?.held?.message ?? null)
      }
    } else {
      revealWorkspace()
    }
    const activation = activationHolder.value
    const draftTabId = hostStartsTerminal
      ? result.startupTerminal?.tabId
      : activation !== false
        ? activation.primaryTabId
        : undefined
    if (!launchFailed && !structuredLaunch && quickAgent && ctx.launchDraftPrompt && draftTabId) {
      // TUI prefill needs a separate chat-composer copy to remain visible after switching views.
      seedNativeChatLaunchDraftForAgentTab({
        tabId: draftTabId,
        agent: quickAgent,
        text: ctx.launchDraftPrompt
      })
    }
    if (
      !launchFailed &&
      !runtimeEnvironmentId &&
      !structuredLaunch &&
      startupPlan &&
      (startupPlan.followupPrompt || startupPlan.draftPrompt) &&
      activation !== false
    ) {
      void ensureAgentStartupInTerminal({
        worktreeId: folderWorkspaceKey(workspace.id),
        primaryTabId: activation.primaryTabId,
        startup: startupPlan
      })
    }
  } catch (error) {
    // Creation succeeded; a transient activation failure must not keep its completed modal open.
    console.error('Failed to activate folder workspace after create:', error)
    options.onDone?.()
  }
}
