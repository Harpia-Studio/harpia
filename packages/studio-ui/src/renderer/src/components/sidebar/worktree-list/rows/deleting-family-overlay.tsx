import React, { useMemo } from 'react'
import type { VirtualItem } from '@tanstack/react-virtual'
import { LoaderCircle } from 'lucide-react'
import { useAppStore } from '@/store/index'
import { useTranslate } from '@/i18n/use-translate'
import { folderWorkspaceToWorktree } from '../../../../../../shared/folder-workspaces/folder-workspace-worktree'
import type { Worktree } from '../../../../../../shared/worktree/types'
import { getDeleteStateForWorktreeHost } from '../../workspace-actions/deletion/worktree-delete-state-host-match'
import type { LineageRowProjection } from '../listing/lineage-row-projection'
import { getRenderRowKey, type RenderRow } from '../listing/render-row'
import { getWorktreeVirtualRowTransform } from '../viewport/virtual-rows'

/** Family root row index to whether its delete is only queued. */
export type DeletingFamilyRoots = ReadonlyMap<number, { queued: boolean }>

const NO_DELETING_FAMILIES: DeletingFamilyRoots = new Map()

function rowWorktree(row: RenderRow): Pick<Worktree, 'id' | 'hostId'> | null {
  if (row.type === 'item') {
    return row.worktree
  }
  return row.type === 'folder-workspace' ? folderWorkspaceToWorktree(row.folderWorkspace) : null
}

/** Rows being deleted that have nested rows under them: one overlay must cover the whole family. */
export function useDeletingFamilyRoots(
  rows: readonly RenderRow[],
  projection: LineageRowProjection
): DeletingFamilyRoots {
  const deleteStates = useAppStore((s) => s.deleteStateByWorktreeId)
  return useMemo(() => {
    if (Object.keys(deleteStates).length === 0) {
      return NO_DELETING_FAMILIES
    }
    const roots = new Map<number, { queued: boolean }>()
    for (let index = 0; index < rows.length; index += 1) {
      const frame = projection.frames[index]
      const worktree =
        frame && frame.root === index && frame.end > index && rowWorktree(rows[index])
      const state = worktree ? getDeleteStateForWorktreeHost(worktree, deleteStates) : undefined
      if (state?.isDeleting) {
        roots.set(index, { queued: state.phase === 'queued' })
      }
    }
    return roots.size > 0 ? roots : NO_DELETING_FAMILIES
  }, [deleteStates, projection, rows])
}

function DeletingFamilyOverlay(props: {
  queued: boolean
  style: React.CSSProperties
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div
      role="status"
      data-worktree-family-deleting-overlay=""
      className="absolute top-0 z-10 flex items-center justify-center rounded-lg bg-background/50 backdrop-blur-[1px]"
      style={props.style}
    >
      <div className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-background px-3 py-1 text-[11px] font-medium text-foreground shadow-sm">
        {props.queued ? null : (
          <LoaderCircle className="size-3.5 animate-spin text-muted-foreground" />
        )}
        {props.queued
          ? t('auto.components.sidebar.WorktreeCard.ef18787206', 'Queued for deletion')
          : t('auto.components.sidebar.WorktreeCard.691ccfd622', 'Deleting…')}
      </div>
    </div>
  )
}

/** One overlay over each visible deleting family, spanning the root row and every nested row. */
export function renderDeletingFamilyOverlays(args: {
  roots: DeletingFamilyRoots
  projection: LineageRowProjection
  renderRows: readonly RenderRow[]
  virtualItems: readonly VirtualItem[]
}): React.JSX.Element[] | null {
  const { roots, projection, renderRows, virtualItems } = args
  if (roots.size === 0 || virtualItems.length === 0) {
    return null
  }
  const overlays: React.JSX.Element[] = []
  for (const [root, { queued }] of roots) {
    const rootFrame = projection.frames[root]
    const visible = virtualItems.filter((item) => item.index >= root && item.index <= rootFrame.end)
    const first = visible[0]
    const last = visible.at(-1)
    if (!first || !last) {
      continue
    }
    const lastFrame = projection.frames[last.index]
    const height = Math.max(
      0,
      last.end - first.start - (last.index === rootFrame.end ? lastFrame.after : 0)
    )
    overlays.push(
      <DeletingFamilyOverlay
        key={`family-deleting:${getRenderRowKey(renderRows[root])}`}
        queued={queued}
        style={{
          left: rootFrame.left + 4,
          right: rootFrame.right,
          height,
          transform: getWorktreeVirtualRowTransform(first.start, 0)
        }}
      />
    )
  }
  return overlays.length > 0 ? overlays : null
}
