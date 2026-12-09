import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import { ArrowLeft, FolderGit2, Search, SlidersHorizontal, Terminal, X } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import type { SettingsRenderContext } from '../page/settings-render-context'
import {
  rankSettingsSearchResults,
  SETTINGS_SEARCH_RESULT_LIMIT,
  type SettingsSearchResult
} from '../navigation/settings-search-results'
import { SettingsDetailSections } from './SettingsDetailSections'
import { SettingsHubQuickPanel, SettingsQuickSetupPanel } from './SettingsQuickControls'
import { HarpiaCliSettingsPage } from '../cli/HarpiaCliSettingsPage'
import {
  getAvailableSectionsForHub,
  getHubById,
  isProjectOrBotSection,
  resolveHubIdForSection,
  SETTINGS_HUB_DEFINITIONS,
  type SettingsHubId
} from './settings-hubs'

type SettingsHubShellProps = {
  context: SettingsRenderContext
}

export function SettingsHubShell({ context }: SettingsHubShellProps): React.JSX.Element {
  const { model, interactions, navigation, actions, view } = context
  const searchQuery = useAppStore((state) => state.settingsSearchInputQuery)
  const setSearchQuery = useAppStore((state) => state.setSettingsSearchQuery)
  const deferredQuery = useDeferredValue(searchQuery)

  const initialHub: SettingsHubId =
    model.settingsNavigationTarget != null
      ? (resolveHubIdForSection(model.activeSectionId) ?? 'quick-setup')
      : 'quick-setup'

  const [activeHubId, setActiveHubId] = useState<SettingsHubId>(initialHub)
  const [detailMode, setDetailMode] = useState<'quick' | 'detail'>(
    model.settingsNavigationTarget != null ? 'detail' : 'quick'
  )
  const [activeDetailSectionId, setActiveDetailSectionId] = useState<string>(
    model.activeSectionId || 'agents'
  )
  const [isProjectMode, setIsProjectMode] = useState<boolean>(
    isProjectOrBotSection(model.activeSectionId)
  )

  useEffect(() => {
    if (!model.activeSectionId) {
      return
    }
    if (isProjectOrBotSection(model.activeSectionId)) {
      setIsProjectMode(true)
      setActiveDetailSectionId(model.activeSectionId)
      return
    }
    if (model.pendingNavRequestTick > 0 || model.settingsNavigationTarget != null) {
      const mappedHub = resolveHubIdForSection(model.activeSectionId)
      if (mappedHub) {
        setIsProjectMode(false)
        setActiveHubId(mappedHub)
        setActiveDetailSectionId(model.activeSectionId)
        setDetailMode(mappedHub === 'quick-setup' ? 'quick' : 'detail')
      }
    }
  }, [model.activeSectionId, model.pendingNavRequestTick, model.settingsNavigationTarget])

  const hubSections = useMemo(
    () => getAvailableSectionsForHub(activeHubId, navigation.navSections),
    [activeHubId, navigation.navSections]
  )

  const availableCountByHub = useMemo(() => {
    const map = new Map<SettingsHubId, number>()
    for (const hub of SETTINGS_HUB_DEFINITIONS) {
      map.set(hub.id, getAvailableSectionsForHub(hub.id, navigation.navSections).length)
    }
    return map
  }, [navigation.navSections])

  const searchResults = useMemo(
    () =>
      rankSettingsSearchResults(deferredQuery, navigation.searchCandidates).slice(
        0,
        SETTINGS_SEARCH_RESULT_LIMIT
      ),
    [deferredQuery, navigation.searchCandidates]
  )

  const handleSelectHub = useCallback(
    (hubId: SettingsHubId) => {
      setIsProjectMode(false)
      setActiveHubId(hubId)
      const sections = getAvailableSectionsForHub(hubId, navigation.navSections)
      const hub = getHubById(hubId)
      const nextDetail = sections[0]?.id ?? hub.defaultDetailSectionId ?? 'general'
      setActiveDetailSectionId(nextDetail)
      setDetailMode('quick')
      void actions.scrollToSection(nextDetail)
    },
    [actions, navigation.navSections]
  )

  const handleSelectDetailSection = useCallback(
    (sectionId: string) => {
      setActiveDetailSectionId(sectionId)
      void actions.scrollToSection(sectionId)
    },
    [actions]
  )

  const handleOpenHubDetail = useCallback(
    (hubId: SettingsHubId, sectionId: string) => {
      setIsProjectMode(false)
      setActiveHubId(hubId)
      setActiveDetailSectionId(sectionId)
      setDetailMode('detail')
      void actions.scrollToSection(sectionId)
    },
    [actions]
  )

  const handleSelectProjectSection = useCallback(
    (sectionId: string) => {
      setIsProjectMode(true)
      setActiveDetailSectionId(sectionId)
      setDetailMode('detail')
      void actions.scrollToSection(sectionId)
    },
    [actions]
  )

  const handleSelectSearchResult = useCallback(
    (result: SettingsSearchResult) => {
      const targetSectionId = result.section.id
      if (isProjectOrBotSection(targetSectionId)) {
        setIsProjectMode(true)
        setActiveDetailSectionId(targetSectionId)
        setDetailMode('detail')
      } else {
        const mappedHub = resolveHubIdForSection(targetSectionId) ?? 'workspace-dev'
        setIsProjectMode(false)
        setActiveHubId(mappedHub)
        setActiveDetailSectionId(targetSectionId)
        setDetailMode('detail')
      }
      setSearchQuery('')
      void actions.openSettingsSearchResult(result)
    },
    [actions, setSearchQuery]
  )

  const activeHub = getHubById(activeHubId)
  const isSearching = searchQuery.trim().length > 0

  return (
    <div
      ref={interactions.setSettingsRootNode}
      className="settings-view-shell flex min-h-0 flex-1 overflow-hidden bg-background text-foreground"
    >
      {/* Consolidated Hub Rail */}
      <aside
        aria-label="Settings hubs"
        className="flex w-[252px] shrink-0 flex-col border-r border-border bg-card/40"
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/60 px-3">
          <button
            type="button"
            onClick={interactions.closeSettingsPageWithPromptGuard}
            className="inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-[#D9531E]"
          >
            <ArrowLeft className="size-4 shrink-0" />
            <span>Back to app</span>
          </button>
        </div>

        <div className="p-3 pb-2">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
            <input
              ref={interactions.searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search settings..."
              aria-label="Search settings"
              className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            />
            {isSearching ? (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2 rounded p-0.5 text-muted-foreground hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-6">
          {isSearching ? (
            <div className="space-y-1 pt-1">
              {searchResults.length === 0 ? (
                <p className="px-2.5 py-4 text-xs text-muted-foreground">
                  No matching settings for &ldquo;{searchQuery.trim()}&rdquo;.
                </p>
              ) : (
                searchResults.map((res) => (
                  <button
                    key={res.key}
                    type="button"
                    onClick={() => handleSelectSearchResult(res)}
                    className="flex w-full flex-col rounded-lg px-2.5 py-2 text-left outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-[#D9531E]"
                  >
                    <span className="truncate text-xs font-medium text-foreground">
                      {res.title}
                    </span>
                    <span className="truncate text-[11px] text-muted-foreground">
                      {res.section.title}
                    </span>
                  </button>
                ))
              )}
            </div>
          ) : (
            <div className="space-y-4 pt-1">
              <div>
                {SETTINGS_HUB_DEFINITIONS.slice(0, 1).map((hub) => {
                  const Icon = hub.icon
                  const isActive = !isProjectMode && activeHubId === hub.id
                  return (
                    <button
                      key={hub.id}
                      type="button"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => handleSelectHub(hub.id)}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
                        isActive
                          ? 'bg-[#D9531E]/15 text-foreground ring-1 ring-[#D9531E]/40'
                          : 'text-foreground/85 hover:bg-muted/70'
                      )}
                    >
                      <Icon
                        className={cn(
                          'size-4 shrink-0',
                          isActive ? 'text-[#D9531E]' : 'text-muted-foreground'
                        )}
                      />
                      <span className="truncate">{hub.title}</span>
                    </button>
                  )
                })}
              </div>

              <div className="space-y-1">
                <p className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
                  Configuration
                </p>
                {SETTINGS_HUB_DEFINITIONS.slice(1).map((hub) => {
                  const Icon = hub.icon
                  const isActive = !isProjectMode && activeHubId === hub.id
                  const moduleCount = availableCountByHub.get(hub.id) ?? 0
                  return (
                    <button
                      key={hub.id}
                      type="button"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => handleSelectHub(hub.id)}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
                        isActive
                          ? 'bg-muted font-medium text-foreground'
                          : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                      )}
                    >
                      <Icon
                        className={cn(
                          'size-4 shrink-0',
                          isActive ? 'text-[#D9531E]' : 'text-muted-foreground'
                        )}
                      />
                      <span className="truncate">{hub.title}</span>
                      {moduleCount > 0 ? (
                        <span className="ml-auto font-mono text-[10px] text-muted-foreground/70">
                          {moduleCount}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>

              <div className="space-y-1 border-t border-border/60 pt-1">
                <p className="px-2.5 pb-1 pt-2 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
                  Projects
                </p>
                {view.repoNavSections.length === 0 ? (
                  <p className="px-2.5 py-1 text-xs text-muted-foreground">No projects linked.</p>
                ) : (
                  view.repoNavSections.map((repo) => {
                    const isActive = isProjectMode && activeDetailSectionId === repo.id
                    return (
                      <button
                        key={repo.id}
                        type="button"
                        onClick={() => handleSelectProjectSection(repo.id)}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
                          isActive
                            ? 'bg-muted font-medium text-foreground'
                            : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                        )}
                      >
                        <FolderGit2 className="size-3.5 shrink-0" />
                        <span className="truncate">{repo.title}</span>
                      </button>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Dedicated Footer Navigation (always visible in all environments) */}
        <div className="shrink-0 border-t border-border/60 p-2.5">
          <button
            type="button"
            aria-current={!isProjectMode && activeHubId === 'harpia-cli' ? 'page' : undefined}
            onClick={() => handleSelectHub('harpia-cli')}
            className={cn(
              'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
              !isProjectMode && activeHubId === 'harpia-cli'
                ? 'bg-[#D9531E]/15 text-foreground ring-1 ring-[#D9531E]/40'
                : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
            )}
          >
            <Terminal
              className={cn(
                'size-4 shrink-0',
                !isProjectMode && activeHubId === 'harpia-cli'
                  ? 'text-[#D9531E]'
                  : 'text-muted-foreground'
              )}
            />
            <span className="truncate">CLI &amp; MCP</span>
            <span className="ml-auto rounded border border-border/80 bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              MCP
            </span>
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-border/70 px-6">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <SlidersHorizontal className="size-3.5 shrink-0" />
            <span>Settings</span>
            <span aria-hidden="true">/</span>
            <span className="truncate font-medium text-foreground">
              {isProjectMode ? 'Project Settings' : activeHub.title}
            </span>
          </div>

          {!isProjectMode && activeHubId !== 'quick-setup' && activeHubId !== 'harpia-cli' ? (
            <div
              role="tablist"
              aria-label="Configuration depth"
              className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={detailMode === 'quick'}
                onClick={() => setDetailMode('quick')}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
                  detailMode === 'quick'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                Quick
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={detailMode === 'detail'}
                onClick={() => setDetailMode('detail')}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
                  detailMode === 'detail'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                Detail ({hubSections.length})
              </button>
            </div>
          ) : null}
        </header>

        {!isProjectMode &&
        activeHubId !== 'quick-setup' &&
        activeHubId !== 'harpia-cli' &&
        detailMode === 'detail' &&
        hubSections.length > 1 ? (
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/50 bg-card/20 px-6 py-2">
            {hubSections.map((section) => {
              const Icon = section.icon
              const isSelected = activeDetailSectionId === section.id
              return (
                <button
                  key={section.id}
                  type="button"
                  onClick={() => handleSelectDetailSection(section.id)}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
                    isSelected
                      ? 'border-[#D9531E]/50 bg-[#D9531E]/12 text-foreground'
                      : 'border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                  )}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{section.title}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        <div
          ref={interactions.setContentScrollNode}
          className="min-h-0 flex-1 overflow-y-auto px-6 py-6 pb-16 [scrollbar-gutter:stable]"
        >
          <div className="mx-auto w-full max-w-[840px] space-y-6">
            {isProjectMode ? (
              <SettingsDetailSections context={context} sectionId={activeDetailSectionId} />
            ) : activeHubId === 'harpia-cli' ? (
              <HarpiaCliSettingsPage />
            ) : activeHubId === 'quick-setup' ? (
              <>
                <div className="space-y-1">
                  <h1 className="text-xl font-semibold tracking-tight text-foreground">
                    {activeHub.title}
                  </h1>
                  <p className="text-sm text-muted-foreground">{activeHub.description}</p>
                </div>
                <SettingsQuickSetupPanel
                  context={context}
                  layout="cards"
                  onOpenHubDetail={handleOpenHubDetail}
                />
              </>
            ) : detailMode === 'quick' ? (
              <>
                <div className="space-y-1">
                  <h1 className="text-xl font-semibold tracking-tight text-foreground">
                    {activeHub.title}
                  </h1>
                  <p className="text-sm text-muted-foreground">{activeHub.description}</p>
                </div>
                <SettingsHubQuickPanel
                  hubId={activeHubId}
                  context={context}
                  sections={hubSections}
                  onOpenDetailSection={(sectionId) => {
                    handleSelectDetailSection(sectionId)
                    setDetailMode('detail')
                  }}
                />
              </>
            ) : (
              <SettingsDetailSections context={context} sectionId={activeDetailSectionId} />
            )}
          </div>
        </div>
      </main>
    </div>
  )
}
