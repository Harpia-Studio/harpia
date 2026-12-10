import type React from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  LoaderCircle,
  Pencil,
  Search,
  X
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ImeInput } from '@/lib/text-input/ime/ime-text-field'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import {
  driveBreadcrumbPath,
  joinHostBrowsePath,
  splitBrowsePath
} from '../../../../../shared/file-access/host-browse-paths'
import { useRemoteFileBrowserListing } from './use-remote-file-browser-listing'
import { basenameOfPath } from './host-browser-places'
import { useHostBrowserController } from './use-host-browser-controller'
import { RemoteFileBrowserPlacesRail } from './RemoteFileBrowserPlacesRail'

// Both IDs select an SSH host owned and listed by the paired server.
type RemoteFileBrowserProps = (
  | { targetId: string; runtimeEnvironmentId?: string }
  | { runtimeEnvironmentId: string; targetId?: never }
) & {
  initialPath?: string
  onSelect: (path: string) => void
  onCancel: () => void
}

type SplitRow = {
  id: string
  name: string
  fullPath: string
  parentHint?: string
  isHidden: boolean
  isAdded: boolean
  isDeep: boolean
}

export function RemoteFileBrowser({
  targetId,
  runtimeEnvironmentId,
  initialPath = '~',
  onSelect,
  onCancel
}: RemoteFileBrowserProps): React.JSX.Element {
  const t = useTranslate()
  const listboxId = useId()
  const errorId = useId()
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pathInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const { fetchListing, homePathRef } = useRemoteFileBrowserListing(targetId, runtimeEnvironmentId)
  const storeRepos = useAppStore((s) => s.repos)
  const existingProjectPaths = useMemo(
    () => storeRepos.map((repo) => repo.path).filter((p): p is string => Boolean(p)),
    [storeRepos]
  )

  const ctrl = useHostBrowserController({
    fetchListing,
    homePathRef,
    initialPath,
    existingProjectPaths,
    onSelect,
    onCancel
  })

  const trimmedQuery = ctrl.query.trim()

  const rows = useMemo<SplitRow[]>(() => {
    if (ctrl.isQueryPathMode && ctrl.pathPreview) {
      return ctrl.pathPreview.dirs.map((d) => {
        const fullPath = joinHostBrowsePath(
          ctrl.pathPreview!.resolvedPath,
          d.name,
          ctrl.pathFlavor
        )
        return {
          id: fullPath,
          name: d.name,
          fullPath,
          parentHint: ctrl.formatShortPath(ctrl.pathPreview!.resolvedPath),
          isHidden: d.name.startsWith('.'),
          isAdded: ctrl.existingProjectSet.has(fullPath),
          isDeep: false
        }
      })
    }
    if (trimmedQuery.length > 0) {
      return ctrl.deepMatches.map((m) => ({
        id: m.fullPath,
        name: m.name,
        fullPath: m.fullPath,
        parentHint: m.isCurrentDir ? undefined : m.parentLabel,
        isHidden: m.isHidden,
        isAdded: m.isExistingProject,
        isDeep: !m.isCurrentDir
      }))
    }
    return ctrl.visibleDirs.map((d) => {
      const fullPath = joinHostBrowsePath(ctrl.resolvedPath, d.name, ctrl.pathFlavor)
      return {
        id: fullPath,
        name: d.name,
        fullPath,
        isHidden: d.name.startsWith('.'),
        isAdded: ctrl.existingProjectSet.has(fullPath),
        isDeep: false
      }
    })
  }, [ctrl, trimmedQuery])

  useEffect(() => {
    setActiveIndex(0)
  }, [ctrl.resolvedPath, trimmedQuery, ctrl.showHidden, ctrl.pathPreview?.resolvedPath])

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-split-row="${activeIndex}"]`)
      ?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, rows])

  useEffect(() => {
    if (editingPath) {
      setPathDraft(ctrl.resolvedPath)
      requestAnimationFrame(() => {
        pathInputRef.current?.focus()
        pathInputRef.current?.select()
      })
    }
  }, [editingPath, ctrl.resolvedPath])

  const activeRow = rows[activeIndex] ?? null
  const targetPath = activeRow ? activeRow.fullPath : ctrl.resolvedPath
  const targetName = basenameOfPath(targetPath, ctrl.pathFlavor)

  const browseParts = splitBrowsePath(ctrl.resolvedPath, ctrl.pathFlavor)
  const breadcrumbPathTo = (segmentIndex: number): string =>
    browseParts.kind === 'drive'
      ? driveBreadcrumbPath(browseParts.driveRoot, browseParts.segments, segmentIndex)
      : `/${browseParts.segments.slice(0, segmentIndex + 1).join('/')}`

  const commitPathDraft = () => {
    const cleaned = pathDraft.trim()
    setEditingPath(false)
    if (cleaned && cleaned !== ctrl.resolvedPath) {
      ctrl.navigate(cleaned)
    }
  }

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeOwnedKeyboardEvent(e)) {
      return
    }
    if (e.key === 'ArrowDown' && rows.length > 0 && !ctrl.pathPreview?.loading) {
      e.preventDefault()
      setActiveIndex((i) => (i + 1) % rows.length)
      return
    }
    if (e.key === 'ArrowUp' && rows.length > 0 && !ctrl.pathPreview?.loading) {
      e.preventDefault()
      setActiveIndex((i) => (i - 1 + rows.length) % rows.length)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (ctrl.pathPreview?.error || ctrl.pathPreview?.loading) {
        return
      }
      if ((e.metaKey || e.ctrlKey) && targetPath) {
        ctrl.selectFolder(targetPath)
        return
      }
      if (
        ctrl.isQueryPathMode &&
        ctrl.pathPreview &&
        !ctrl.pathPreview.error &&
        ctrl.pathPreview.trailingFilter === ''
      ) {
        ctrl.navigate(ctrl.pathPreview.resolvedPath)
        return
      }
      if (activeRow) {
        ctrl.navigate(activeRow.fullPath)
      } else if (ctrl.resolvedPath && !ctrl.loading) {
        ctrl.selectFolder(ctrl.resolvedPath)
      }
      return
    }
    if (e.key === 'Backspace' && ctrl.query === '' && ctrl.canGoUp) {
      e.preventDefault()
      ctrl.goUp()
      return
    }
    if (e.key === 'Escape') {
      if (ctrl.query) {
        e.preventDefault()
        e.stopPropagation()
        ctrl.setQuery('')
      } else {
        ctrl.onCancel()
      }
    }
  }

  const selectDisabled =
    ctrl.loading || !targetPath || Boolean(ctrl.pathPreview?.loading || ctrl.pathPreview?.error)

  return (
    <div
      data-host-browser-split="true"
      className="flex flex-col min-w-0 w-full bg-background overflow-hidden"
    >
      <div className="grid grid-cols-1 sm:grid-cols-[228px_minmax(0,1fr)] sm:grid-rows-[minmax(0,1fr)] sm:h-[min(640px,calc(100dvh-7rem))]">
        <RemoteFileBrowserPlacesRail ctrl={ctrl} />

        <div className="flex flex-col min-w-0 min-h-0 h-[420px] sm:h-auto">
          {/* Navigation + Editable Breadcrumbs + Integrated Close */}
          <div className="flex items-center gap-2 border-b border-border px-3.5 h-12 bg-muted/15 shrink-0">
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={ctrl.goBack}
                disabled={!ctrl.canGoBack}
                aria-label={t('auto.components.sidebar.RemoteFileBrowser.backFolder', 'Back')}
                className="p-2 rounded hover:bg-accent disabled:opacity-30 transition-colors cursor-pointer disabled:cursor-default"
              >
                <ArrowLeft className="size-4" />
              </button>
              <button
                type="button"
                onClick={ctrl.goForward}
                disabled={!ctrl.canGoForward}
                aria-label={t('auto.components.sidebar.RemoteFileBrowser.forwardFolder', 'Forward')}
                className="p-2 rounded hover:bg-accent disabled:opacity-30 transition-colors cursor-pointer disabled:cursor-default"
              >
                <ArrowRight className="size-4" />
              </button>
              <button
                type="button"
                onClick={ctrl.goUp}
                disabled={!ctrl.canGoUp}
                aria-label={t(
                  'auto.components.sidebar.RemoteFileBrowser.parentFolder',
                  'Parent folder'
                )}
                className="p-2 rounded hover:bg-accent disabled:opacity-30 transition-colors cursor-pointer disabled:cursor-default"
              >
                <ArrowUp className="size-4" />
              </button>
            </div>

            {editingPath ? (
              <ImeInput
                ref={pathInputRef}
                type="text"
                spellCheck={false}
                value={pathDraft}
                onChange={(e) => setPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeOwnedKeyboardEvent(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    commitPathDraft()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setEditingPath(false)
                  }
                }}
                onBlur={commitPathDraft}
                aria-label={t(
                  'auto.components.sidebar.RemoteFileBrowser.editPathLabel',
                  'Edit directory path'
                )}
                className="h-8 flex-1 min-w-0 rounded-sm border border-harpia-rust/60 bg-background px-2.5 font-mono text-xs text-foreground focus:outline-none"
              />
            ) : (
              <div className="flex-1 min-w-0 flex items-center gap-0.5 overflow-x-auto scrollbar-none rounded-sm border border-border/70 bg-background px-2.5 h-8">
                <button
                  type="button"
                  onClick={() => ctrl.navigate('/')}
                  className="text-xs font-mono text-muted-foreground hover:text-foreground px-1 shrink-0 cursor-pointer"
                >
                  /
                </button>
                {browseParts.kind === 'drive' ? (
                  <span className="inline-flex items-center shrink-0">
                    <ChevronRight className="size-3 text-muted-foreground/45" />
                    <button
                      type="button"
                      onClick={() => ctrl.navigate(browseParts.driveRoot)}
                      className={cn(
                        'text-xs font-mono px-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer max-w-[140px] truncate',
                        browseParts.segments.length === 0
                          ? 'text-foreground font-semibold'
                          : 'text-muted-foreground'
                      )}
                    >
                      {browseParts.driveRoot.slice(0, 2)}
                    </button>
                  </span>
                ) : null}
                {browseParts.segments.map((seg, idx) => {
                  const segPath = breadcrumbPathTo(idx)
                  const isLast = idx === browseParts.segments.length - 1
                  return (
                    <span key={segPath} className="inline-flex items-center shrink-0">
                      <ChevronRight className="size-3 text-muted-foreground/45" />
                      <button
                        type="button"
                        onClick={() => ctrl.navigate(segPath)}
                        className={cn(
                          'text-xs font-mono px-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer max-w-[180px] truncate',
                          isLast ? 'text-foreground font-semibold' : 'text-muted-foreground'
                        )}
                      >
                        {seg}
                      </button>
                    </span>
                  )
                })}
                <button
                  type="button"
                  onClick={() => setEditingPath(true)}
                  title={t(
                    'auto.components.sidebar.RemoteFileBrowser.editPathButton',
                    'Edit path'
                  )}
                  aria-label={t(
                    'auto.components.sidebar.RemoteFileBrowser.editPathButton',
                    'Edit path'
                  )}
                  className="ml-auto pl-2 text-muted-foreground/70 hover:text-foreground transition-colors cursor-pointer shrink-0"
                >
                  <Pencil className="size-3.5" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={ctrl.onCancel}
              aria-label={t('auto.components.ui.dialog.f26c4baeda', 'Close')}
              className="shrink-0 p-2 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <X className="size-4" />
            </button>
          </div>

          {/* Deep Search & Path Bar */}
          <div className="flex items-center gap-2.5 border-b border-border/70 px-3.5 h-12 shrink-0">
            <Search className="size-4 text-harpia-rust shrink-0" />
            <ImeInput
              ref={searchInputRef}
              type="text"
              role="combobox"
              aria-expanded
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={
                activeRow && activeIndex >= 0 ? `${listboxId}-${activeIndex}` : undefined
              }
              aria-invalid={Boolean(ctrl.pathPreview?.error)}
              aria-describedby={ctrl.pathPreview?.error ? errorId : undefined}
              aria-label={t(
                'auto.components.sidebar.RemoteFileBrowser.inputLabel',
                'Filter or path'
              )}
              autoFocus
              spellCheck={false}
              value={ctrl.query}
              onChange={(e) => ctrl.setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={t(
                'auto.components.sidebar.RemoteFileBrowser.globalSearchPlaceholder',
                'Search folders across ~/repos, ~ or paste a path...'
              )}
              className="w-full bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
            />
            {ctrl.pathPreview?.loading ? (
              <LoaderCircle className="size-4 animate-spin text-muted-foreground shrink-0" />
            ) : null}
            {ctrl.query ? (
              <button
                type="button"
                onClick={() => {
                  ctrl.setQuery('')
                  searchInputRef.current?.focus()
                }}
                aria-label={t('auto.components.sidebar.RemoteFileBrowser.clearSearch', 'Clear search')}
                className="p-1 rounded text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="size-4" />
              </button>
            ) : (
              <span className="shrink-0 rounded-sm bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                {rows.length}
              </span>
            )}
          </div>

          {ctrl.pathPreview?.error ? (
            <p
              id={errorId}
              role="alert"
              className="px-3 py-1.5 text-[11px] text-destructive bg-destructive/10 border-b border-destructive/20 shrink-0"
            >
              {ctrl.pathPreview.error}
            </p>
          ) : null}

          {/* Folder List */}
          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={t('auto.components.sidebar.RemoteFileBrowser.entriesLabel', 'Folder entries')}
            className="flex-1 overflow-y-auto scrollbar-sleek p-2"
          >
            {ctrl.loading ? (
              <div className="flex h-full items-center justify-center">
                <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
              </div>
            ) : ctrl.error ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
                <p className="text-xs text-destructive">{ctrl.error}</p>
                <Button variant="outline" size="sm" className="h-7 text-xs" onClick={ctrl.goHome}>
                  {t('auto.components.sidebar.RemoteFileBrowser.returnHome', 'Return to Home')}
                </Button>
              </div>
            ) : rows.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                <FolderOpen className="size-5 text-muted-foreground/50" />
                <p className="text-xs text-muted-foreground">
                  {trimmedQuery
                    ? t('auto.components.sidebar.RemoteFileBrowser.00c4235c10', "No matches for '{{value0}}'", {
                        value0: trimmedQuery
                      })
                    : t('auto.components.sidebar.RemoteFileBrowser.noSubfolders', 'No subfolders here')}
                </p>
                <div className="flex items-center gap-2">
                  {trimmedQuery ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => ctrl.setQuery('')}
                    >
                      {t('auto.components.sidebar.RemoteFileBrowser.clearSearch', 'Clear search')}
                    </Button>
                  ) : null}
                  {ctrl.hiddenDirCount > 0 && !ctrl.showHidden && !trimmedQuery ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={ctrl.toggleShowHidden}
                    >
                      {t(
                        'auto.components.sidebar.RemoteFileBrowser.showHiddenCount',
                        'Show {{count}} hidden',
                        { count: ctrl.hiddenDirCount }
                      )}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {rows.map((row, idx) => {
                  const isActive = idx === activeIndex
                  const showDeepDivider =
                    trimmedQuery.length > 0 && row.isDeep && (idx === 0 || !rows[idx - 1]?.isDeep)
                  return (
                    <div key={row.id}>
                      {showDeepDivider ? (
                        <div className="px-2.5 pt-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/70">
                          {t(
                            'auto.components.sidebar.RemoteFileBrowser.otherWorkspaceRoots',
                            'Other workspace roots'
                          )}
                        </div>
                      ) : null}
                      <div
                        id={`${listboxId}-${idx}`}
                        role="option"
                        aria-selected={isActive}
                        data-selected={isActive}
                        data-split-row={idx}
                        onMouseDown={(e) => {
                          if ((e.target as HTMLElement).closest('button')) return
                          e.preventDefault()
                          searchInputRef.current?.focus()
                        }}
                        onClick={() => setActiveIndex(idx)}
                        onDoubleClick={() => ctrl.navigate(row.fullPath)}
                        className={cn(
                          'group flex items-center gap-2.5 rounded-sm px-3 h-10 text-[13px] cursor-pointer transition-colors select-none',
                          isActive
                            ? 'bg-accent text-foreground'
                            : 'text-foreground/90 hover:bg-accent/55'
                        )}
                      >
                        <Folder
                          className={cn(
                            'size-4 shrink-0',
                            isActive
                              ? 'text-harpia-rust'
                              : row.isHidden
                                ? 'text-muted-foreground/45'
                                : 'text-muted-foreground'
                          )}
                        />
                        <span
                          className={cn(
                            'truncate font-medium',
                            row.isHidden && 'text-muted-foreground'
                          )}
                        >
                          {row.name}
                        </span>
                        {row.isAdded ? (
                          <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {t('auto.components.sidebar.RemoteFileBrowser.addedBadge', 'Added')}
                          </span>
                        ) : null}
                        {row.parentHint ? (
                          <span className="ml-auto truncate font-mono text-[11px] text-muted-foreground/75 max-w-[220px]">
                            {row.parentHint}
                          </span>
                        ) : (
                          <span className="ml-auto" />
                        )}
                        <button
                          type="button"
                          tabIndex={-1}
                          onClick={(e) => {
                            e.stopPropagation()
                            ctrl.navigate(row.fullPath)
                          }}
                          className={cn(
                            'shrink-0 inline-flex items-center gap-1 rounded-sm px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-background/80 transition-opacity cursor-pointer',
                            isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                          )}
                        >
                          <span>{t('auto.components.sidebar.RemoteFileBrowser.openAction', 'Open')}</span>
                          <ChevronRight className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          tabIndex={-1}
                          onClick={(e) => {
                            e.stopPropagation()
                            ctrl.selectFolder(row.fullPath)
                          }}
                          className={cn(
                            'shrink-0 inline-flex items-center gap-1 rounded-sm px-2.5 py-1 text-xs font-medium transition-opacity cursor-pointer',
                            isActive
                              ? 'opacity-100 bg-primary text-primary-foreground'
                              : 'opacity-0 group-hover:opacity-100 bg-secondary text-secondary-foreground hover:bg-primary hover:text-primary-foreground'
                          )}
                        >
                          <Check className="size-3.5" />
                          <span>{t('auto.components.sidebar.RemoteFileBrowser.addAction', 'Add')}</span>
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Integrated Flush Footer */}
      <div className="flex items-center justify-between gap-3 border-t border-border bg-muted/20 px-4 h-14 shrink-0">
        <code
          className="min-w-0 truncate font-mono text-xs text-muted-foreground"
          title={targetPath}
        >
          {ctrl.formatShortPath(targetPath) || '~'}
        </code>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="outline" size="sm" className="h-9 px-3.5 text-xs" onClick={ctrl.onCancel}>
            {t('auto.components.sidebar.RemoteFileBrowser.f8b1deb1a4', 'Cancel')}
          </Button>
          <Button
            size="sm"
            className="h-9 px-4 text-xs max-w-[260px]"
            disabled={selectDisabled}
            onClick={() => ctrl.selectFolder(targetPath)}
            title={targetPath}
          >
            <span className="truncate">
              {targetPath
                ? t(
                    'auto.components.sidebar.RemoteFileBrowser.selectNamedFolder',
                    'Select "{{name}}"',
                    { name: targetName }
                  )
                : t('auto.components.sidebar.RemoteFileBrowser.9e060f5815', 'Select folder')}
            </span>
          </Button>
        </div>
      </div>
    </div>
  )
}
