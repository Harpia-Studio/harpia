import type React from 'react'
import { Clock, Code2, Eye, EyeOff, Folder, HardDrive, Home, Pin, X } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import type { QuickPlace } from './host-browser-places'
import type { HostBrowserController } from './use-host-browser-controller'

function RailPlaceIcon({ kind, className }: { kind: QuickPlace['kind']; className?: string }) {
  if (kind === 'home') return <Home className={className} />
  if (kind === 'dev') return <Code2 className={className} />
  if (kind === 'pinned') return <Pin className={className} />
  if (kind === 'recent') return <Clock className={className} />
  if (kind === 'root') return <HardDrive className={className} />
  return <Folder className={className} />
}

export function RemoteFileBrowserPlacesRail({
  ctrl
}: {
  ctrl: HostBrowserController
}): React.JSX.Element {
  const t = useTranslate()
  const favorites = ctrl.places.filter(
    (p) => p.kind === 'home' || p.kind === 'dev' || p.kind === 'system'
  )
  const pinned = ctrl.places.filter((p) => p.kind === 'pinned')
  const recents = ctrl.places.filter((p) => p.kind === 'recent')
  const roots = ctrl.places.filter((p) => p.kind === 'root')

  const isAlreadyFavorite =
    favorites.some((f) => f.path === ctrl.resolvedPath) || ctrl.resolvedPath === '/'
  const currentPinned = ctrl.isPinned(ctrl.resolvedPath)

  return (
    <aside className="flex flex-col min-h-0 border-b sm:border-b-0 sm:border-r border-border bg-muted/25 min-w-0">
      <div className="flex-1 overflow-y-auto scrollbar-sleek p-2.5 space-y-4">
        <div>
          <div className="px-2.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/70">
            {t('auto.components.sidebar.RemoteFileBrowser.placesHeading', 'Places')}
          </div>
          <div className="space-y-0.5">
            {favorites.map((place) => {
              const active = ctrl.resolvedPath === place.path
              return (
                <button
                  key={place.id}
                  type="button"
                  onClick={() => ctrl.navigate(place.path)}
                  className={cn(
                    'w-full flex items-center gap-2.5 rounded-sm px-2.5 h-9 text-[13px] text-left transition-colors cursor-pointer',
                    active
                      ? 'bg-accent text-foreground font-medium'
                      : 'text-muted-foreground hover:bg-accent/55 hover:text-foreground'
                  )}
                >
                  <RailPlaceIcon
                    kind={place.kind}
                    className={cn(
                      'size-4 shrink-0',
                      active ? 'text-harpia-rust' : 'text-muted-foreground'
                    )}
                  />
                  <span className="truncate">{place.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        {pinned.length > 0 ? (
          <div>
            <div className="px-2.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/70">
              {t('auto.components.sidebar.RemoteFileBrowser.pinnedHeading', 'Pinned')}
            </div>
            <div className="space-y-0.5">
              {pinned.map((place) => {
                const active = ctrl.resolvedPath === place.path
                return (
                  <div
                    key={place.id}
                    className={cn(
                      'group flex items-center gap-1 rounded-sm px-2.5 h-9 text-[13px] transition-colors',
                      active
                        ? 'bg-accent text-foreground font-medium'
                        : 'text-muted-foreground hover:bg-accent/55 hover:text-foreground'
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => ctrl.navigate(place.path)}
                      title={place.path}
                      className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <Pin
                        className={cn(
                          'size-4 shrink-0',
                          active ? 'text-harpia-rust' : 'text-muted-foreground/80'
                        )}
                      />
                      <span className="truncate">{place.label}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => ctrl.togglePinPath(place.path)}
                      title={t('auto.components.sidebar.RemoteFileBrowser.unpinFolder', 'Unpin')}
                      aria-label={t(
                        'auto.components.sidebar.RemoteFileBrowser.unpinFolderNamed',
                        'Unpin {{name}}',
                        { name: place.label }
                      )}
                      className="opacity-0 group-hover:opacity-100 p-1 rounded text-muted-foreground hover:text-foreground cursor-pointer transition-opacity"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        {recents.length > 0 ? (
          <div>
            <div className="px-2.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/70">
              {t('auto.components.sidebar.RemoteFileBrowser.recentHeading', 'Recent')}
            </div>
            <div className="space-y-0.5">
              {recents.slice(0, 4).map((place) => {
                const active = ctrl.resolvedPath === place.path
                return (
                  <button
                    key={place.id}
                    type="button"
                    onClick={() => ctrl.navigate(place.path)}
                    title={place.path}
                    className={cn(
                      'w-full flex items-center gap-2.5 rounded-sm px-2.5 h-9 text-[13px] text-left transition-colors cursor-pointer',
                      active
                        ? 'bg-accent text-foreground font-medium'
                        : 'text-muted-foreground hover:bg-accent/55 hover:text-foreground'
                    )}
                  >
                    <Clock className="size-4 shrink-0 text-muted-foreground/80" />
                    <span className="truncate">{place.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        <div>
          <div className="px-2.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/70">
            {t('auto.components.sidebar.RemoteFileBrowser.hostHeading', 'Host')}
          </div>
          <div className="space-y-0.5">
            {roots.map((place) => {
              const active = ctrl.resolvedPath === place.path
              return (
                <button
                  key={place.id}
                  type="button"
                  onClick={() => ctrl.navigate(place.path)}
                  className={cn(
                    'w-full flex items-center gap-2.5 rounded-sm px-2.5 h-9 text-[13px] text-left transition-colors cursor-pointer',
                    active
                      ? 'bg-accent text-foreground font-medium'
                      : 'text-muted-foreground hover:bg-accent/55 hover:text-foreground'
                  )}
                >
                  <HardDrive className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{place.label}</span>
                </button>
              )
            })}
          </div>
        </div>
      </div>

      {/* Rail Footer Controls */}
      <div className="border-t border-border/80 p-2.5 space-y-1">
        {ctrl.resolvedPath && !isAlreadyFavorite ? (
          <button
            type="button"
            onClick={() => ctrl.togglePinPath(ctrl.resolvedPath)}
            className={cn(
              'w-full flex items-center gap-2 rounded-sm px-2.5 h-8 text-xs transition-colors cursor-pointer',
              currentPinned
                ? 'bg-harpia-rust-soft text-foreground font-medium'
                : 'text-muted-foreground hover:bg-accent/55 hover:text-foreground'
            )}
          >
            <Pin className={cn('size-3.5 shrink-0', currentPinned && 'text-harpia-rust')} />
            <span className="truncate">
              {currentPinned
                ? t('auto.components.sidebar.RemoteFileBrowser.pinnedToRail', 'Pinned to rail')
                : t('auto.components.sidebar.RemoteFileBrowser.pinThisFolder', 'Pin this folder')}
            </span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={ctrl.toggleShowHidden}
          className={cn(
            'w-full flex items-center justify-between rounded-sm px-2.5 h-8 text-xs transition-colors cursor-pointer',
            ctrl.showHidden
              ? 'bg-accent text-foreground font-medium'
              : 'text-muted-foreground hover:bg-accent/55 hover:text-foreground'
          )}
        >
          <span className="inline-flex items-center gap-2">
            {ctrl.showHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
            <span>{t('auto.components.sidebar.RemoteFileBrowser.hiddenLabel', 'Hidden')}</span>
          </span>
          <span className="font-mono text-[11px] tabular-nums opacity-75">{ctrl.hiddenDirCount}</span>
        </button>
      </div>
    </aside>
  )
}
