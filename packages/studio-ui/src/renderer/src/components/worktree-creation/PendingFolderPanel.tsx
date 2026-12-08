import React from 'react'
import { Loader2, RotateCcw } from 'lucide-react'
import { useAppStore } from '@/store'
import {
  dismissBackgroundRepoWorkspaceCreation,
  retryBackgroundRepoWorkspaceCreation
} from '@/lib/workspace/creation/folder-creation-flow'
import { folderCreationProgressLabel } from '@/lib/workspace/creation/pending-folder-creation'
import { useTranslate } from '@/i18n/use-translate'
import WorktreeCreationTabStrip from './WorktreeCreationTabStrip'
import { formatElapsedTime, useWorktreeCreationClock } from './worktree-creation-clock'

/** In-frame placeholder of a multi-repo workspace that has no chat: its progress phase, or the failure with Retry and Dismiss. */
export default function PendingFolderPanel({
  creationId,
  reserveCollapsedSidebarHeaderSpace = false
}: {
  creationId: string
  reserveCollapsedSidebarHeaderSpace?: boolean
}): React.JSX.Element | null {
  const t = useTranslate()
  const entry = useAppStore((s) => s.pendingFolderCreations[creationId])
  const progressLabelId = React.useId()
  const now = useWorktreeCreationClock(entry?.status === 'creating')
  if (!entry) {
    return null
  }
  const dismiss = (): void => dismissBackgroundRepoWorkspaceCreation(creationId)
  const isError = entry.status === 'error'
  return (
    <div className="absolute inset-0 flex flex-col bg-background">
      <WorktreeCreationTabStrip
        title={entry.request.name}
        isError={isError}
        reserveCollapsedSidebarHeaderSpace={reserveCollapsedSidebarHeaderSpace}
        onCancel={dismiss}
      />
      <div className="min-h-0 flex-1 p-3">
        {isError ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="font-medium text-destructive">
              {t(
                'auto.components.worktree.creation.PendingFolderPanel.failedTitle',
                'Couldn’t create workspace'
              )}
            </span>
            <span className="text-muted-foreground">
              {entry.error ??
                t(
                  'auto.components.worktree.creation.PendingFolderPanel.failedFallback',
                  'Something went wrong while creating the workspace.'
                )}
            </span>
            <button
              type="button"
              onClick={() => retryBackgroundRepoWorkspaceCreation(creationId)}
              className="inline-flex items-center gap-1 text-foreground hover:underline"
            >
              <RotateCcw className="size-3" />
              {t('auto.components.worktree.creation.WorktreeCreationPanel.34dd5ee38b', 'Retry')}
            </button>
            <button
              type="button"
              onClick={dismiss}
              className="text-muted-foreground hover:text-foreground hover:underline"
            >
              {t('auto.components.worktree.creation.WorktreeCreationPanel.dabd226118', 'Dismiss')}
            </button>
          </div>
        ) : (
          <div className="flex min-h-0 max-w-3xl items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 shrink-0 animate-spin" />
            <span id={progressLabelId} className="tabular-nums">
              {folderCreationProgressLabel(entry, t)}
            </span>
            <span className="text-muted-foreground/70">
              {formatElapsedTime(now - entry.startedAt)}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
