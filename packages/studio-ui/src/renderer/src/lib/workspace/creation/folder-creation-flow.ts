import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store/index'
import { createNonSecureContextUuid as createBrowserUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { folderWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import type {
  FolderWorkspaceCreateInput,
  FolderWorkspaceCreateResult
} from '../../../../../shared/folder-workspaces/folder-workspace-create'
import {
  formatWorkspaceCreateError,
  getWorkspaceCreateErrorToastMessage
} from '@/lib/workspace/creation/workspace-create-error-format'
import {
  folderCreationOpensNativeChat,
  heldFolderChatOf,
  type RepoWorkspaceCreationRequest
} from '@/lib/workspace/creation/pending-folder-creation'
import {
  findCreatedFolderWorkspace,
  settleCreatedWorkspace
} from '@/lib/workspace/creation/folder-creation-settle'
import {
  finishFolderWorkspaceCreate,
  type FolderWorkspaceTailContext
} from '@/lib/workspace/creation/folder-creation-execute'

type RunRepoWorkspaceCreationArgs = {
  creationId: string
  input: FolderWorkspaceCreateInput
  createFolderWorkspace: (
    input: FolderWorkspaceCreateInput
  ) => Promise<FolderWorkspaceCreateResult | null>
  tail: FolderWorkspaceTailContext
}

/** One attempt: create the workspace, then reveal it and start its agent with whatever the pending chat took. */
export async function executeRepoWorkspaceCreation(
  args: RunRepoWorkspaceCreationArgs
): Promise<void> {
  const { creationId } = args
  const result = await args.createFolderWorkspace({ ...args.input, creationId })
  if (!result) {
    throw new Error(
      translate('auto.lib.folderCreationFlow.notCreated', 'The workspace could not be created.')
    )
  }
  const store = useAppStore.getState()
  const entry = store.pendingFolderCreations[creationId]
  // Dismissed while main worked: the workspace exists and lists normally, so nothing pulls the user to it.
  if (!entry) {
    return
  }
  const opensChat = folderCreationOpensNativeChat(entry)
  try {
    finishFolderWorkspaceCreate({ ...args.tail, isCancelled: () => false }, result, {
      pending: {
        creationId,
        held: heldFolderChatOf(entry),
        chatSessionOptions: entry.chatSessionOptions
      },
      beforeActivate: () => {
        if (opensChat) {
          // The chat launch owns the captured input from here; its tab replaces the pending chat.
          store.updatePendingFolderCreation(creationId, {
            phase: 'starting-agent',
            worktreeId: folderWorkspaceKey(result.folderWorkspace.id),
            chatInputHandedOff: true,
            chatHandedOffAt: Date.now()
          })
        }
      },
      onDone: () => store.removePendingFolderCreation(creationId)
    })
  } catch (error) {
    // The workspace exists: a thrown tail step is a warning, never a creation error that Retry would repeat.
    settleCreatedWorkspace(creationId, result.folderWorkspace, error)
  }
}

function showFolderCreationError(creationId: string, error: unknown): void {
  const store = useAppStore.getState()
  const entry = store.pendingFolderCreations[creationId]
  if (!entry) {
    return
  }
  const created = findCreatedFolderWorkspace(entry)
  if (created) {
    settleCreatedWorkspace(creationId, created, error)
    return
  }
  const message = getWorkspaceCreateErrorToastMessage(formatWorkspaceCreateError(error))
  const selected = store.activePendingCreationId === creationId && store.activeView === 'terminal'
  store.updatePendingFolderCreation(creationId, {
    status: 'error',
    error: message,
    loaderVisible: true
  })
  if (!selected) {
    toast.error(message)
  }
}

// Contain fire-and-forget rejections or the pending row stays stuck without an error.
function startAttempt(creationId: string, request: RepoWorkspaceCreationRequest): void {
  request.run(creationId).catch((error: unknown) => {
    console.error('folder workspace create: failed', creationId, error)
    showFolderCreationError(creationId, error)
  })
}

/** Start a multi-repo create without blocking the composer; the pending row (or chat) owns progress and errors. */
export function runBackgroundRepoWorkspaceCreation(request: RepoWorkspaceCreationRequest): string {
  const store = useAppStore.getState()
  // Plain-HTTP LAN clients lack randomUUID; createBrowserUuid uses getRandomValues fallback.
  const creationId = createBrowserUuid()
  const opensChat = folderCreationOpensNativeChat({ request })
  store.beginPendingFolderCreation(
    {
      creationId,
      status: 'creating',
      phase: 'preparing',
      startedAt: Date.now(),
      indeterminate: request.runtimeEnvironmentId !== null,
      loaderVisible: true,
      request
    },
    // A chat-bound create is the chat itself; any other keeps the user's view and shows only its row.
    { activate: opensChat }
  )
  if (opensChat) {
    store.setActiveView('terminal')
  }
  store.setSidebarOpen(true)
  startAttempt(creationId, request)
  return creationId
}

/** Re-run a failed create from its row or panel, reusing the captured request and any held chat input. */
export function retryBackgroundRepoWorkspaceCreation(creationId: string): void {
  const store = useAppStore.getState()
  const entry = store.pendingFolderCreations[creationId]
  if (!entry) {
    return
  }
  // A failed attempt may have created the workspace anyway (a remote create that outlived its timeout).
  const created = findCreatedFolderWorkspace(entry)
  if (created) {
    settleCreatedWorkspace(
      creationId,
      created,
      new Error(entry.error ?? 'The create reported a failure.')
    )
    return
  }
  store.updatePendingFolderCreation(creationId, {
    status: 'creating',
    loaderVisible: true,
    startedAt: Date.now(),
    phase: 'preparing',
    error: undefined,
    progress: undefined,
    folderWorkspaceId: undefined,
    worktreeId: undefined,
    chatInputHandedOff: undefined,
    chatHandedOffAt: undefined
  })
  store.setActivePendingWorktreeCreation(creationId)
  store.setActiveView('terminal')
  store.setSidebarOpen(true)
  startAttempt(creationId, entry.request)
}

export function dismissBackgroundRepoWorkspaceCreation(creationId: string): void {
  useAppStore.getState().removePendingFolderCreation(creationId)
}
