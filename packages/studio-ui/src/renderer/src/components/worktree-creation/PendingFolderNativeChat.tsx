import React from 'react'
import { useAppStore } from '@/store/index'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import {
  dismissBackgroundRepoWorkspaceCreation,
  retryBackgroundRepoWorkspaceCreation
} from '@/lib/workspace/creation/folder-creation-flow'
import { structuredAgentLabel } from '@/lib/agent-session/launch/structured-agent-session-launch-label'
import { holdNativeChatStagedInput } from '@/components/native-chat/drafts/native-chat-draft-attachment-staging'
import { pendingCreationChatDraftScopeKey } from '@/lib/workspace/creation/pending-worktree-creation'
import { folderCreationHeldMessage } from '@/lib/workspace/creation/pending-folder-creation'
import { shouldPreserveEditableFocus } from '@/lib/text-input/focus/editable-focus-preservation'
import { NativeChatComposer } from '@/components/native-chat/composer/NativeChatComposer'
import type { NativeChatComposerHandle } from '@/components/native-chat/composer/native-chat-composer-types'
import type { NativeChatStructuredComposerTransport } from '@/components/native-chat/composer/submit/native-chat-structured-composer-transport'
import { useNativeChatComposerError } from '@/components/native-chat/composer/controls/use-native-chat-composer-notice'
import type { NativeChatComposerNotice } from '@/components/native-chat/composer/controls/native-chat-composer-notice'
import { NativeChatEmptyState } from '@/components/native-chat/host-access/NativeChatEmptyState'
import {
  NATIVE_CHAT_APPEARANCE_ROOT_CLASS,
  NATIVE_CHAT_TRANSCRIPT_COLUMN_CLASS,
  nativeChatTranscriptOuterClass
} from '@/components/native-chat/appearance/native-chat-appearance-style'
import { useNativeChatStoreAppearanceStyle } from '@/components/native-chat/appearance/use-native-chat-store-appearance-style'
import { pendingChatAccountOwner } from '@/lib/workspace/ownership/visible-account-surface'
import WorktreeCreationTabStrip from './WorktreeCreationTabStrip'
import { WorktreeSetupSteps } from './WorktreeSetupSteps'
import { deriveFolderSetupSteps } from './folder-setup-steps'
import { HeldMessageRow } from './HeldMessageRow'
import { useWorktreeCreationClock } from './worktree-creation-clock'
import {
  usePendingNativeChatOptions,
  type PendingNativeChatOptionsSource
} from './use-pending-native-chat-options'

const NO_COMMAND_CAUSES = {
  working: false,
  prompt: false,
  background: false,
  sending: false,
  retry: false
} as const

function pickPendingFolderChatOption(
  creationId: string,
  picked: Readonly<Record<string, string>>
): void {
  const store = useAppStore.getState()
  const current = store.pendingFolderCreations[creationId]
  if (current && !current.chatInputHandedOff) {
    store.updatePendingFolderCreation(creationId, {
      chatSessionOptions: { ...current.chatSessionOptions, ...picked }
    })
  }
}

/** A multi-repo workspace's chat pane while it is created: the composer takes the first message now and the launch sends it. */
export default function PendingFolderNativeChat({
  creationId,
  reserveCollapsedSidebarHeaderSpace = false
}: {
  creationId: string
  reserveCollapsedSidebarHeaderSpace?: boolean
}): React.JSX.Element | null {
  const t = useTranslate()
  const entry = useAppStore((s) => s.pendingFolderCreations[creationId])
  const executionHostId = useAppStore(
    (s) => pendingChatAccountOwner(s, creationId).hostId ?? undefined
  )
  const optionsSource = React.useMemo((): PendingNativeChatOptionsSource | undefined => {
    if (!entry) {
      return undefined
    }
    const { launchInputs } = entry.request
    return {
      creationId,
      chatInputHandedOff: entry.chatInputHandedOff,
      request: {
        agent: entry.request.agent,
        launchInputs: {
          sessionOptions: launchInputs?.sessionOptions,
          chatSessionOptions: {
            ...(launchInputs?.chatSessionOptions ?? launchInputs?.sessionOptions),
            ...entry.chatSessionOptions
          }
        }
      }
    }
  }, [creationId, entry])
  // No checkout exists yet to read model lists from, so the pill uses the host's catalog.
  const options = usePendingNativeChatOptions(
    optionsSource,
    executionHostId,
    undefined,
    pickPendingFolderChatOption
  )
  const appearanceStyle = useNativeChatStoreAppearanceStyle()
  const composerRef = React.useRef<NativeChatComposerHandle>(null)
  const { composerError, reportComposerError } = useNativeChatComposerError(NO_COMMAND_CAUSES)
  const status = entry?.status
  const handedOff = entry?.chatInputHandedOff === true
  const heldMessage = entry ? folderCreationHeldMessage(entry) : null
  const held = heldMessage !== null
  // Progress shows only in the steps card after a send, never above the composer.
  const now = useWorktreeCreationClock(status === 'creating' && held)

  const transport = React.useMemo((): NativeChatStructuredComposerTransport => {
    const sendBlockedReason =
      handedOff && status !== 'error'
        ? t('auto.components.worktree.creation.PendingFolderNativeChat.opening', 'Opening chat…')
        : status === 'error'
          ? t(
              'auto.components.worktree.creation.PendingFolderNativeChat.blockedFailed',
              'Retry creating the workspace to send'
            )
          : held
            ? t(
                'auto.components.worktree.creation.PendingFolderNativeChat.blockedHeld',
                'Sends when the workspace is ready'
              )
            : undefined
    return {
      capturePresentation: () => () => true,
      // Commands go to the agent as the first message, so nothing is handled here.
      dispatchCommand: async () => ({ handled: false, accepted: false, error: null }),
      send: (text, attachments, request) => {
        const store = useAppStore.getState()
        const current = store.pendingFolderCreations[creationId]
        if (
          !current ||
          current.status !== 'creating' ||
          current.chatInputHandedOff ||
          folderCreationHeldMessage(current) !== null
        ) {
          return false
        }
        holdNativeChatStagedInput(pendingCreationChatDraftScopeKey(creationId), {
          text,
          attachments
        })
        store.updatePendingFolderCreation(creationId, {
          heldChatMessage: text,
          heldChatAttachments: attachments.map(({ id, path, connectionId }) => ({
            id,
            path,
            ...(connectionId ? { connectionId } : {})
          })),
          heldChatSkills: request?.skills
        })
        return true
      },
      ...(sendBlockedReason ? { sendBlockedReason } : {}),
      optionsSurface: options.surface,
      optionSnapshot: options.snapshot,
      pendingCreationId: creationId,
      worktreeId: undefined,
      attachmentStagingScope: pendingCreationChatDraftScopeKey(creationId),
      onError: reportComposerError,
      runtime: 'local',
      sessionId: pendingCreationChatDraftScopeKey(creationId),
      runtimeEnvironmentId: null
    }
  }, [
    creationId,
    handedOff,
    held,
    options.snapshot,
    options.surface,
    reportComposerError,
    status,
    t
  ])

  const notices = React.useMemo(
    (): NativeChatComposerNotice[] =>
      composerError ? [{ key: 'composer-error', kind: 'error', ...composerError }] : [],
    [composerError]
  )

  // Runs once per creation; a field elsewhere keeps its focus.
  React.useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!shouldPreserveEditableFocus(document.activeElement)) {
        composerRef.current?.focus()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  if (!entry || entry.request.agent === null) {
    return null
  }
  const agent = entry.request.agent
  const isError = entry.status === 'error'
  const tabId = `${pendingCreationChatDraftScopeKey(creationId)}:tab`
  const steps =
    held || isError ? (
      <WorktreeSetupSteps
        steps={deriveFolderSetupSteps(entry, now)}
        agentLabel={structuredAgentLabel(agent)}
        error={
          isError
            ? (entry.error ??
              t(
                'auto.components.worktree.creation.PendingFolderPanel.failedFallback',
                'Something went wrong while creating the workspace.'
              ))
            : null
        }
        onRetry={() => retryBackgroundRepoWorkspaceCreation(creationId)}
        onDismiss={() => dismissBackgroundRepoWorkspaceCreation(creationId)}
      />
    ) : null

  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <WorktreeCreationTabStrip
        title={entry.request.name}
        isError={isError}
        reserveCollapsedSidebarHeaderSpace={reserveCollapsedSidebarHeaderSpace}
        onCancel={() => dismissBackgroundRepoWorkspaceCreation(creationId)}
      />
      <div
        data-native-chat-root="true"
        className={cn(NATIVE_CHAT_APPEARANCE_ROOT_CLASS, 'flex min-h-0 w-full flex-1 flex-col')}
        style={appearanceStyle}
        data-native-chat-scheme={appearanceStyle.colorScheme}
      >
        <div className="relative flex min-h-0 flex-1 flex-col bg-chat-canvas">
          {steps ? (
            <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
              <div className={nativeChatTranscriptOuterClass(false)}>
                <div className={NATIVE_CHAT_TRANSCRIPT_COLUMN_CLASS}>
                  {heldMessage !== null ? (
                    <HeldMessageRow
                      creationId={creationId}
                      text={heldMessage}
                      images={entry.heldChatAttachments}
                    />
                  ) : null}
                  {steps}
                </div>
              </div>
            </div>
          ) : (
            <NativeChatEmptyState kind="empty" agent={agent} />
          )}
        </div>
        <NativeChatComposer
          ref={composerRef}
          terminalTabId={tabId}
          paneKey={`${tabId}:composer`}
          draftScopeKey={pendingCreationChatDraftScopeKey(creationId)}
          targetPtyId={null}
          agent={agent}
          structuredTransport={transport}
          notices={notices}
          workspacePending
        />
      </div>
    </div>
  )
}
