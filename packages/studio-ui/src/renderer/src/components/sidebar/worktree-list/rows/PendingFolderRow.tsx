import React from 'react'
import { AlertTriangle, Loader2, RotateCcw, X } from 'lucide-react'
import { useAppStore } from '@/store/index'
import { cn } from '@/lib/class-names'
import {
  folderCreationProgressLabel,
  type PendingFolderCreation
} from '@/lib/workspace/creation/pending-folder-creation'
import {
  dismissBackgroundRepoWorkspaceCreation,
  retryBackgroundRepoWorkspaceCreation
} from '@/lib/workspace/creation/folder-creation-flow'
import { translate } from '@/i18n/i18n'
import { useTranslate, type Translate } from '@/i18n/use-translate'

function statusLabel(entry: PendingFolderCreation, t: Translate = translate): string {
  return entry.status === 'error'
    ? (entry.error ??
        t('auto.components.sidebar.PendingFolderRow.creationFailed', 'Creation failed'))
    : folderCreationProgressLabel(entry, t)
}

const ICON_BUTTON_CLASS =
  'mr-1 flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100'

/** Sidebar row of a multi-repo workspace that is still being created: progress phases, or the failure with Retry and Dismiss. */
export function PendingFolderRow({
  creationId,
  entry
}: {
  creationId: string
  entry: PendingFolderCreation
}): React.JSX.Element {
  const t = useTranslate()
  const active = useAppStore((s) => s.activePendingCreationId === creationId)
  const isError = entry.status === 'error'
  return (
    <div
      className={cn(
        'group flex w-full items-center gap-1 rounded-md transition-colors',
        active
          ? 'border border-sidebar-ring/35 bg-sidebar-accent/70 ring-1 ring-sidebar-ring/30'
          : 'border border-transparent hover:bg-sidebar-accent/60'
      )}
    >
      <button
        type="button"
        // No real workspace exists yet; the pending surface owns the content area.
        onClick={() => {
          const store = useAppStore.getState()
          store.setActivePendingWorktreeCreation(creationId)
          store.updatePendingFolderCreation(creationId, { loaderVisible: true })
          store.setActiveView('terminal')
        }}
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {isError ? (
            <AlertTriangle className="size-3.5 text-destructive" />
          ) : (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-sidebar-foreground">
            {entry.request.name}
          </span>
          <span
            className={cn(
              'block truncate text-[11px] tabular-nums',
              isError ? 'text-destructive/90' : 'text-muted-foreground'
            )}
          >
            {statusLabel(entry, t)}
          </span>
        </span>
      </button>
      {isError ? (
        <button
          type="button"
          title={t('auto.components.sidebar.PendingFolderRow.retry', 'Retry')}
          aria-label={t(
            'auto.components.sidebar.PendingFolderRow.retryAria',
            'Retry workspace creation'
          )}
          onClick={() => retryBackgroundRepoWorkspaceCreation(creationId)}
          className={cn(ICON_BUTTON_CLASS, 'opacity-100')}
        >
          <RotateCcw className="size-3.5" />
        </button>
      ) : null}
      <button
        type="button"
        title={
          isError
            ? t('auto.components.sidebar.PendingFolderRow.dismiss', 'Dismiss')
            : t('auto.components.sidebar.PendingFolderRow.hide', 'Hide')
        }
        aria-label={
          isError
            ? t(
                'auto.components.sidebar.PendingFolderRow.dismissAria',
                'Dismiss workspace creation'
              )
            : t(
                'auto.components.sidebar.PendingFolderRow.hideAria',
                'Hide workspace creation progress'
              )
        }
        onClick={() => dismissBackgroundRepoWorkspaceCreation(creationId)}
        className={cn(
          ICON_BUTTON_CLASS,
          isError ? 'opacity-100' : 'can-hover:opacity-0 group-hover:opacity-100'
        )}
      >
        <X className="size-3.5" />
      </button>
    </div>
  )
}
