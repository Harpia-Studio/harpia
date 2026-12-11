import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, GitBranch, Loader2, RotateCcw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatUiRelativeTime } from '@/i18n/relative-time-format'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { errorMessage } from '../../../../../shared/errors/error-message'
import type { DeletedWorkspaceEntry } from '../../../../../shared/workspace/deleted-workspaces'
import {
  permanentlyDeleteTrashedWorkspace,
  restoreDeletedWorkspaces
} from '../workspace-actions/deletion/deleted-workspaces-actions'
import { useDeletedWorkspaces } from '../workspace-actions/deletion/use-deleted-workspaces'

const RecentlyDeletedWorkspacesDialog = lazy(
  () => import('../workspace-actions/deletion/RecentlyDeletedWorkspacesDialog')
)

type DeletedWorktreeBridgeApi = {
  listDeleted?: () => Promise<unknown>
  restoreDeleted?: (args: { workspaceId: string }) => Promise<unknown>
  purgeDeleted?: (args: { workspaceId: string }) => Promise<unknown>
}

type DeletedWorkspaceItem = {
  id: string
  worktreeId?: string
  path: string
  name: string
  branch: string
  deletedAtMs: number
  source: 'bridge' | 'store'
  storeEntry?: DeletedWorkspaceEntry
}

function normalizeDeletedWorkspacePath(raw: unknown): string {
  if (typeof raw !== 'string') {
    return ''
  }
  const trimmed = raw.trim().replaceAll('\\', '/')
  if (!trimmed) {
    return ''
  }
  const withoutTrailing = trimmed.replace(/\/+$/, '')
  return (withoutTrailing || '/').toLowerCase()
}

function getDeletedWorktreeBridgeApi(): DeletedWorktreeBridgeApi | null {
  const worktrees: unknown = typeof window !== 'undefined' ? window.api?.worktrees : undefined
  if (!worktrees || typeof worktrees !== 'object') {
    return null
  }
  return worktrees as DeletedWorktreeBridgeApi
}

function extractRawDeletedRecords(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter(
      (entry): entry is Record<string, unknown> =>
        typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    )
  }
  if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>
    const list = record.workspaces ?? record.deleted ?? record.items
    if (Array.isArray(list)) {
      return list.filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      )
    }
  }
  return []
}

function normalizeDeletedWorkspaceRecords(payload: unknown): DeletedWorkspaceItem[] {
  const items: DeletedWorkspaceItem[] = []
  const seenIds = new Set<string>()
  const seenPaths = new Set<string>()
  for (const row of extractRawDeletedRecords(payload)) {
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!id || seenIds.has(id)) {
      continue
    }
    const rawPath = typeof row.path === 'string' ? row.path.trim() : ''
    const normalizedPath = normalizeDeletedWorkspacePath(rawPath)
    if (normalizedPath && seenPaths.has(normalizedPath)) {
      continue
    }
    seenIds.add(id)
    const worktreeId =
      typeof row.worktreeId === 'string' && row.worktreeId.trim() ? row.worktreeId.trim() : undefined
    if (worktreeId) {
      seenIds.add(worktreeId)
    }
    if (normalizedPath) {
      seenPaths.add(normalizedPath)
    }
    const rawBranch = typeof row.branch === 'string' ? row.branch : ''
    const branch = rawBranch.replace(/^refs\/heads\//, '')
    const displayName =
      typeof row.displayName === 'string' && row.displayName.trim()
        ? row.displayName.trim()
        : typeof row.name === 'string' && row.name.trim()
          ? row.name.trim()
          : branch || (rawPath ? rawPath : id)
    const deletedAtRaw =
      typeof row.deletedAtMs === 'number' && Number.isFinite(row.deletedAtMs)
        ? row.deletedAtMs
        : typeof row.deletedAt === 'number' && Number.isFinite(row.deletedAt)
          ? row.deletedAt
          : typeof row.updatedAtMs === 'number' && Number.isFinite(row.updatedAtMs)
            ? row.updatedAtMs
            : Date.now()
    items.push({
      id,
      ...(worktreeId ? { worktreeId } : {}),
      path: rawPath,
      name: displayName,
      branch,
      deletedAtMs: deletedAtRaw,
      source: 'bridge'
    })
  }
  items.sort((left, right) => right.deletedAtMs - left.deletedAtMs || left.id.localeCompare(right.id))
  return items
}

export const RecentlyDeletedWorkspacesBar = React.memo(function RecentlyDeletedWorkspacesBar() {
  const t = useTranslate()
  const activeModal = useAppStore((s) => s.activeModal)
  const fetchAllWorktrees = useAppStore((s) => s.fetchAllWorktrees)
  const storeEntries = useDeletedWorkspaces()

  const [bridgeItems, setBridgeItems] = useState<DeletedWorkspaceItem[]>([])
  const [expanded, setExpanded] = useState(false)
  const [pendingById, setPendingById] = useState<ReadonlyMap<string, 'restore' | 'purge'>>(
    () => new Map()
  )
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadDeletedFromBridge = useCallback(async () => {
    const api = getDeletedWorktreeBridgeApi()
    if (!api || typeof api.listDeleted !== 'function') {
      return
    }
    try {
      const payload = await api.listDeleted()
      if (!mountedRef.current) {
        return
      }
      setBridgeItems(normalizeDeletedWorkspaceRecords(payload))
    } catch {
      // Non-fatal: keep last known list if backend is temporarily busy.
    }
  }, [])

  useEffect(() => {
    void loadDeletedFromBridge()
    const unsubscribe = window.api?.worktrees?.onChanged?.(() => {
      void loadDeletedFromBridge()
    })
    return () => {
      unsubscribe?.()
    }
  }, [loadDeletedFromBridge])

  useEffect(() => {
    if (expanded) {
      void loadDeletedFromBridge()
    }
  }, [expanded, loadDeletedFromBridge])

  const deletedWorkspaces = useMemo<DeletedWorkspaceItem[]>(() => {
    const byId = new Map<string, DeletedWorkspaceItem>()
    const seenIds = new Set<string>()
    const seenPaths = new Set<string>()
    for (const item of bridgeItems) {
      const normalizedPath = normalizeDeletedWorkspacePath(item.path)
      if (seenIds.has(item.id) || (normalizedPath && seenPaths.has(normalizedPath))) {
        continue
      }
      byId.set(item.id, item)
      seenIds.add(item.id)
      if (item.worktreeId) {
        seenIds.add(item.worktreeId)
      }
      if (normalizedPath) {
        seenPaths.add(normalizedPath)
      }
    }
    for (const entry of storeEntries) {
      const normalizedPath = normalizeDeletedWorkspacePath(entry.path)
      if (seenIds.has(entry.id) || (normalizedPath && seenPaths.has(normalizedPath))) {
        continue
      }
      byId.set(entry.id, {
        id: entry.id,
        path: entry.path,
        name: entry.displayName,
        branch: entry.branch.replace(/^refs\/heads\//, ''),
        deletedAtMs: entry.deletedAt,
        source: 'store',
        storeEntry: entry
      })
      seenIds.add(entry.id)
      if (normalizedPath) {
        seenPaths.add(normalizedPath)
      }
    }
    return [...byId.values()].sort(
      (left, right) => right.deletedAtMs - left.deletedAtMs || left.id.localeCompare(right.id)
    )
  }, [bridgeItems, storeEntries])

  const setPending = useCallback((id: string, action: 'restore' | 'purge' | null) => {
    setPendingById((prev) => {
      const next = new Map(prev)
      if (action) {
        next.set(id, action)
      } else {
        next.delete(id)
      }
      return next
    })
  }, [])

  const handleRestore = useCallback(
    async (item: DeletedWorkspaceItem) => {
      setPending(item.id, 'restore')
      try {
        const api = getDeletedWorktreeBridgeApi()
        if (item.source === 'bridge' && api && typeof api.restoreDeleted === 'function') {
          await api.restoreDeleted({ workspaceId: item.id })
          await fetchAllWorktrees()
          await loadDeletedFromBridge()
          toast(
            t('auto.components.sidebar.deletedWorkspaces.restored', 'Restored "{{name}}"', {
              name: item.name
            })
          )
        } else if (item.storeEntry) {
          const entry = item.storeEntry
          const ref =
            entry.kind === 'folder'
              ? {
                  kind: 'folder' as const,
                  id: entry.id,
                  folderWorkspaceId: entry.folderWorkspaceId,
                  ...(entry.hostId ? { hostId: entry.hostId } : {}),
                  displayName: entry.displayName
                }
              : {
                  kind: 'worktree' as const,
                  id: entry.id,
                  ...(entry.hostId ? { hostId: entry.hostId } : {}),
                  displayName: entry.displayName
                }
          await restoreDeletedWorkspaces([ref], { openFirst: true })
          await loadDeletedFromBridge()
        }
      } catch (error: unknown) {
        toast.error(
          t(
            'auto.components.sidebar.deletedWorkspaces.restoreFailed',
            'Failed to restore workspace'
          ),
          { description: errorMessage(error) }
        )
      } finally {
        if (mountedRef.current) {
          setPending(item.id, null)
        }
      }
    },
    [fetchAllWorktrees, loadDeletedFromBridge, setPending, t]
  )

  const handlePurge = useCallback(
    async (item: DeletedWorkspaceItem) => {
      setPending(item.id, 'purge')
      try {
        const api = getDeletedWorktreeBridgeApi()
        if (item.source === 'bridge' && api && typeof api.purgeDeleted === 'function') {
          await api.purgeDeleted({ workspaceId: item.id })
          await loadDeletedFromBridge()
        } else if (item.storeEntry) {
          await permanentlyDeleteTrashedWorkspace(item.storeEntry)
          await loadDeletedFromBridge()
        }
      } catch (error: unknown) {
        toast.error(
          t(
            'auto.components.sidebar.deletedWorkspaces.permanentDeleteFailed',
            'Failed to permanently delete workspace'
          ),
          { description: errorMessage(error) }
        )
      } finally {
        if (mountedRef.current) {
          setPending(item.id, null)
        }
      }
    },
    [loadDeletedFromBridge, setPending, t]
  )

  const dialog =
    activeModal === 'recently-deleted-workspaces' ? (
      <Suspense fallback={null}>
        <RecentlyDeletedWorkspacesDialog />
      </Suspense>
    ) : null

  if (deletedWorkspaces.length === 0) {
    return dialog
  }

  const now = Date.now()

  return (
    <>
      <div className="border-t border-worktree-sidebar-border">
        {expanded ? (
          <div className="scrollbar-sleek max-h-60 overflow-y-auto border-b border-worktree-sidebar-border bg-worktree-sidebar/95 px-2 py-1.5">
            <ul className="space-y-1">
              {deletedWorkspaces.map((item) => {
                const pendingAction = pendingById.get(item.id)
                const busy = pendingAction !== undefined
                const meta = [
                  item.branch && item.branch !== item.name ? item.branch : '',
                  formatUiRelativeTime(Math.min(0, item.deletedAtMs - now))
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <li
                    key={item.id}
                    className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-worktree-sidebar-accent/60"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-worktree-sidebar-foreground">
                          {item.name}
                        </div>
                        {meta ? (
                          <div className="truncate text-2xs text-muted-foreground">{meta}</div>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={busy}
                            aria-label={t(
                              'auto.components.sidebar.deletedWorkspaces.restore',
                              'Restore'
                            )}
                            className="size-6 text-muted-foreground hover:text-foreground"
                            onClick={() => void handleRestore(item)}
                          >
                            {pendingAction === 'restore' ? (
                              <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                            ) : (
                              <RotateCcw className="size-3" />
                            )}
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top" sideOffset={4}>
                          {t('auto.components.sidebar.deletedWorkspaces.restore', 'Restore')}
                        </TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={busy}
                            aria-label={t(
                              'auto.components.sidebar.deletedWorkspaces.deletePermanently',
                              'Delete permanently'
                            )}
                            className="size-6 text-muted-foreground hover:text-destructive"
                            onClick={() => void handlePurge(item)}
                          >
                            {pendingAction === 'purge' ? (
                              <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                            ) : (
                              <Trash2 className="size-3" />
                            )}
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top" sideOffset={4}>
                          {t(
                            'auto.components.sidebar.deletedWorkspaces.deletePermanently',
                            'Delete permanently'
                          )}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}

        <div className="px-2 py-1">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="sidebar-recently-deleted-trigger"
            className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-worktree-sidebar-accent hover:text-worktree-sidebar-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Trash2 className="size-3.5 shrink-0" />
              <span className="truncate">
                {t('auto.components.sidebar.deletedWorkspaces.sidebarLabel', 'Recently Deleted')}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
              <span>{deletedWorkspaces.length}</span>
              {expanded ? (
                <ChevronDown className="size-3 shrink-0" />
              ) : (
                <ChevronUp className="size-3 shrink-0" />
              )}
            </span>
          </button>
        </div>
      </div>
      {dialog}
    </>
  )
})
