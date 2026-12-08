import { useMemo, useSyncExternalStore } from 'react'
import { FolderGit2, LoaderCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import { recomputeOn } from '@/lib/recompute-on'
import { cn } from '@/lib/class-names'
import type { FolderWorkspace } from '../../../../../shared/folder-workspaces/folder-workspace-types'
import {
  getRepoWorkspaceRemovalsVersion,
  isRepoWorkspaceRemovalPending,
  removeRepoFromRepoWorkspace,
  subscribeRepoWorkspaceRemovals
} from './folder-repo-workspace-remove'

/** One remove row per project a multi-repo workspace holds. */
export function FolderRepoRemoveRows({
  folderWorkspace: folder,
  memberRepoIds,
  className
}: {
  folderWorkspace: FolderWorkspace
  memberRepoIds: ReadonlySet<string>
  className?: string
}): React.JSX.Element | null {
  const t = useTranslate()
  const repos = useAppStore((s) => s.repos)
  const removalsVersion = useSyncExternalStore(
    subscribeRepoWorkspaceRemovals,
    getRepoWorkspaceRemovalsVersion
  )
  const memberRepos = useMemo(
    () => repos.filter((repo) => memberRepoIds.has(repo.id)),
    [repos, memberRepoIds]
  )
  if (memberRepos.length === 0) {
    return null
  }
  return (
    <ul className={cn('flex w-full flex-col gap-1 text-left', className)}>
      {memberRepos.map((repo) => {
        const removing = recomputeOn([removalsVersion], () =>
          isRepoWorkspaceRemovalPending(folder, repo)
        )
        return (
          <li
            key={repo.id}
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1 hover:bg-accent/50"
          >
            <span className="flex min-w-16 flex-1 items-center gap-2">
              <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-xs text-foreground" title={repo.path}>
                {repo.displayName}
              </span>
            </span>
            <Button
              variant="outline"
              size="xs"
              disabled={removing}
              onClick={() => void removeRepoFromRepoWorkspace(folder, repo)}
            >
              {removing ? <LoaderCircle className="animate-spin" /> : null}
              {t(
                'auto.components.rightSidebar.FolderRepoRemoveRows.remove',
                'Remove from workspace'
              )}
            </Button>
          </li>
        )
      })}
    </ul>
  )
}
