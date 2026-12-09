import { Suspense, lazy, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  ArrowLeft,
  ChevronRight,
  FolderGit2,
  Search,
  SlidersHorizontal,
  Terminal,
  X
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import type { SettingsRenderContext } from '../page/settings-render-context'
import {
  rankSettingsSearchResults,
  SETTINGS_SEARCH_RESULT_LIMIT,
  type SettingsSearchResult
} from '../navigation/settings-search-results'
import { SettingsQuickSetupPanel } from './SettingsQuickControls'
import { HarpiaCliSettingsPage } from '../cli/HarpiaCliSettingsPage'
import {
  getAvailableSectionsForHub,
  getHubById,
  isProjectOrBotSection,
  resolveHubIdForSection,
  SETTINGS_HUB_DEFINITIONS,
  type SettingsHubId
} from './settings-hubs'

const LazySettingsDetailSections = lazy(() =>
  import('./SettingsDetailSections').then((m) => ({ default: m.SettingsDetailSections }))
)

const LazyLogsMetricsPane = import.meta.env.DEV
  ? lazy(() => import('./LogsMetricsPane'))
  : null

/** Anti-flicker fallback: stays invisible for <200ms loads (Motion Frequency Gate). */
function SettingsPaneFallback(): React.JSX.Element | null {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 200)
    return () => window.clearTimeout(timer)
  }, [])
  if (!visible) {
    return null
  }
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 py-8 text-sm text-muted-foreground"
    >
      <span>Loading panel…</span>
    </div>
  )
}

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
  const [openHubId, setOpenHubId] = useState<SettingsHubId | null>(
    initialHub !== 'quick-setup' && initialHub !== 'logs-metrics' ? initialHub : null
  )
  const [projectsOpen, setProjectsOpen] = useState<boolean>(
    isProjectOrBotSection(model.activeSectionId)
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
      setProjectsOpen(true)
      setActiveDetailSectionId(model.activeSectionId)
      return
    }
    if (model.pendingNavRequestTick > 0 || model.settingsNavigationTarget != null) {
      const mappedHub = resolveHubIdForSection(model.activeSectionId)
      if (mappedHub) {
        setIsProjectMode(false)
        setActiveHubId(mappedHub)
        setActiveDetailSectionId(model.activeSectionId)
        if (mappedHub !== 'quick-setup' && mappedHub !== 'logs-metrics') {
          setOpenHubId(mappedHub)
        }
      }
    }
  }, [model.activeSectionId, model.pendingNavRequestTick, model.settingsNavigationTarget])

  const sectionsByHub = useMemo(() => {
    const map = new Map<SettingsHubId, ReturnType<typeof getAvailableSectionsForHub>>()
    for (const hub of SETTINGS_HUB_DEFINITIONS) {
      map.set(hub.id, getAvailableSectionsForHub(hub.id, navigation.navSections))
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

  const handleSelectQuickSetup = useCallback(() => {
    setIsProjectMode(false)
    setActiveHubId('quick-setup')
    setOpenHubId(null)
  }, [])

  const handleSelectLogsMetrics = useCallback(() => {
    setIsProjectMode(false)
    setActiveHubId('logs-metrics')
  }, [])

  const handleToggleHub = useCallback(
    (hubId: SettingsHubId) => {
      const sections = sectionsByHub.get(hubId) ?? []
      const hub = getHubById(hubId)

      // Single-section hub: navigate straight there without an accordion wrapper.
      if (sections.length <= 1) {
        const target = sections[0]?.id ?? hub.defaultDetailSectionId ?? 'general'
        setIsProjectMode(false)
        setActiveHubId(hubId)
        setOpenHubId(null)
        setActiveDetailSectionId(target)
        void actions.scrollToSection(target)
        return
      }

      // Focused Accordion: clicking an open hub collapses it; clicking a closed hub opens only it and selects its first section.
      if (openHubId === hubId) {
        setOpenHubId(null)
        return
      }

      setOpenHubId(hubId)
      setProjectsOpen(false)
      setIsProjectMode(false)
      const keepCurrent =
        !isProjectMode &&
        activeHubId === hubId &&
        sections.some((section) => section.id === activeDetailSectionId)
      const nextSectionId = keepCurrent
        ? activeDetailSectionId
        : (sections[0]?.id ?? hub.defaultDetailSectionId ?? 'general')
      setActiveHubId(hubId)
      setActiveDetailSectionId(nextSectionId)
      void actions.scrollToSection(nextSectionId)
    },
    [actions, activeDetailSectionId, activeHubId, isProjectMode, openHubId, sectionsByHub]
  )

  const handleSelectChildSection = useCallback(
    (hubId: SettingsHubId, sectionId: string) => {
      setIsProjectMode(false)
      setActiveHubId(hubId)
      setOpenHubId(hubId)
      setActiveDetailSectionId(sectionId)
      void actions.scrollToSection(sectionId)
    },
    [actions]
  )

  const handleSelectProjectSection = useCallback(
    (sectionId: string) => {
      setIsProjectMode(true)
      setProjectsOpen(true)
      setOpenHubId(null)
      setActiveDetailSectionId(sectionId)
      void actions.scrollToSection(sectionId)
    },
    [actions]
  )

  const handleSelectSearchResult = useCallback(
    (result: SettingsSearchResult) => {
      const targetSectionId = result.section.id
      if (isProjectOrBotSection(targetSectionId)) {
        setIsProjectMode(true)
        setProjectsOpen(true)
        setOpenHubId(null)
        setActiveDetailSectionId(targetSectionId)
      } else {
        const mappedHub = resolveHubIdForSection(targetSectionId) ?? 'workspace-dev'
        setIsProjectMode(false)
        setActiveHubId(mappedHub)
        setOpenHubId(mappedHub === 'quick-setup' ? null : mappedHub)
        setActiveDetailSectionId(targetSectionId)
      }
      setSearchQuery('')
      void actions.openSettingsSearchResult(result)
    },
    [actions, setSearchQuery]
  )

  const activeHub = getHubById(activeHubId)
  const activeHubSections = sectionsByHub.get(activeHubId) ?? []
  const activeSectionMeta = activeHubSections.find((s) => s.id === activeDetailSectionId)
  const activeProjectMeta = view.repoNavSections.find((r) => r.id === activeDetailSectionId)
  const isSearching = searchQuery.trim().length > 0

  return (
    <div
      ref={interactions.setSettingsRootNode}
      className="settings-view-shell flex min-h-0 flex-1 overflow-hidden bg-background text-foreground"
    >
      {/* Left Sidebar — Focused Accordion */}
      <aside
        data-settings-sidebar=""
        aria-label="Settings navigation"
        className="flex w-[200px] shrink-0 flex-col border-r border-border bg-sidebar sm:w-[228px] lg:w-[256px]"
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3">
          <button
            type="button"
            onClick={interactions.closeSettingsPageWithPromptGuard}
            className="inline-flex min-h-8 items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
          >
            <ArrowLeft aria-hidden="true" className="size-4 shrink-0" />
            <span>Back to app</span>
          </button>
        </div>

        <div className="p-3 pb-2">
          <div className="relative flex items-center">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground" />
            <input
              ref={interactions.searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search settings..."
              aria-label="Search settings"
              className="h-9 w-full rounded-lg border border-input bg-background pl-8.5 pr-8 text-[13px] text-foreground placeholder:text-muted-foreground outline-none focus-visible:border-harpia-rust focus-visible:ring-2 focus-visible:ring-harpia-rust/40"
            />
            {isSearching ? (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2 rounded-md p-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div>

        <nav
          aria-label="Settings sections"
          className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4 [scrollbar-gutter:stable]"
        >
          {isSearching ? (
            <div className="space-y-1 pt-1">
              {searchResults.length === 0 ? (
                <p className="px-2.5 py-4 text-[13px] text-muted-foreground">
                  No matching settings for &ldquo;{searchQuery.trim()}&rdquo;.
                </p>
              ) : (
                searchResults.map((res) => (
                  <button
                    key={res.key}
                    type="button"
                    onClick={() => handleSelectSearchResult(res)}
                    className="flex min-h-9 w-full flex-col rounded-lg px-2.5 py-2 text-left outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none"
                  >
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {res.title}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {res.section.title}
                    </span>
                  </button>
                ))
              )}
            </div>
          ) : (
            <div className="space-y-3 pt-1">
              {/* Pinned Quick Setup */}
              <div>
                {SETTINGS_HUB_DEFINITIONS.slice(0, 1).map((hub) => {
                  const Icon = hub.icon
                  const isActive = !isProjectMode && activeHubId === hub.id
                  return (
                    <button
                      key={hub.id}
                      type="button"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={handleSelectQuickSetup}
                      className={cn(
                        'flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                        isActive
                          ? 'bg-harpia-rust-soft text-foreground ring-1 ring-harpia-rust-ring'
                          : 'text-foreground/90 hover:bg-muted'
                      )}
                    >
                      <Icon
                        aria-hidden="true"
                        className={cn(
                          'size-4 shrink-0',
                          isActive ? 'text-harpia-rust-ink' : 'text-muted-foreground'
                        )}
                      />
                      <span className="truncate">{hub.title}</span>
                    </button>
                  )
                })}
              </div>

              {/* Focused Accordion Configuration Hubs */}
              <div className="space-y-0.5">
                <p className="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  Configuration
                </p>
                {SETTINGS_HUB_DEFINITIONS.slice(1).map((hub) => {
                  const Icon = hub.icon
                  const sections = sectionsByHub.get(hub.id) ?? []
                  if (sections.length === 0) {
                    return null
                  }
                  const hasChildren = sections.length > 1
                  const isExpanded = hasChildren && openHubId === hub.id
                  const isActiveHub = !isProjectMode && activeHubId === hub.id
                  const panelId = `settings-hub-panel-${hub.id}`

                  return (
                    <div key={hub.id}>
                      <button
                        type="button"
                        aria-expanded={hasChildren ? isExpanded : undefined}
                        aria-controls={hasChildren ? panelId : undefined}
                        aria-current={!hasChildren && isActiveHub ? 'page' : undefined}
                        onClick={() => handleToggleHub(hub.id)}
                        className={cn(
                          'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                          !hasChildren && isActiveHub
                            ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                            : isActiveHub
                              ? 'font-semibold text-foreground hover:bg-muted'
                              : 'font-medium text-foreground/80 hover:bg-muted hover:text-foreground'
                        )}
                      >
                        <Icon
                          aria-hidden="true"
                          className={cn(
                            'size-4 shrink-0',
                            isActiveHub ? 'text-harpia-rust-ink' : 'text-muted-foreground'
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate">{hub.title}</span>
                        {hasChildren ? (
                          <ChevronRight
                            aria-hidden="true"
                            className={cn(
                              'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                              isExpanded && 'rotate-90 text-foreground'
                            )}
                          />
                        ) : null}
                      </button>

                      {isExpanded ? (
                        <div
                          id={panelId}
                          className="my-1 ml-[18px] space-y-0.5 border-l border-border pl-2.5"
                        >
                          {sections.map((section) => {
                            const isSelected = isActiveHub && activeDetailSectionId === section.id
                            return (
                              <button
                                key={section.id}
                                type="button"
                                aria-current={isSelected ? 'page' : undefined}
                                onClick={() => handleSelectChildSection(hub.id, section.id)}
                                className={cn(
                                  'flex min-h-8 w-full items-center rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                                  isSelected
                                    ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                                    : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                                )}
                              >
                                <span className="truncate">{section.title}</span>
                              </button>
                            )
                          })}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>

              {/* Collapsible Projects Section */}
              <div className="space-y-0.5 border-t border-border pt-2.5">
                <p className="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  Workspace
                </p>
                <button
                  type="button"
                  aria-expanded={projectsOpen}
                  aria-controls="settings-projects-panel"
                  onClick={() => {
                    setProjectsOpen((prev) => {
                      const next = !prev
                      if (next) {
                        setOpenHubId(null)
                      }
                      return next
                    })
                  }}
                  className={cn(
                    'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                    isProjectMode
                      ? 'font-semibold text-foreground hover:bg-muted'
                      : 'font-medium text-foreground/80 hover:bg-muted hover:text-foreground'
                  )}
                >
                  <FolderGit2
                    aria-hidden="true"
                    className={cn(
                      'size-4 shrink-0',
                      isProjectMode ? 'text-harpia-rust-ink' : 'text-muted-foreground'
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    Projects{view.repoNavSections.length > 0 ? ` (${view.repoNavSections.length})` : ''}
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                      projectsOpen && 'rotate-90 text-foreground'
                    )}
                  />
                </button>

                {projectsOpen ? (
                  <div
                    id="settings-projects-panel"
                    className="my-1 ml-[18px] space-y-0.5 border-l border-border pl-2.5"
                  >
                    {view.repoNavSections.length === 0 ? (
                      <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
                        No projects linked.
                      </p>
                    ) : (
                      view.repoNavSections.map((repo) => {
                        const isActive = isProjectMode && activeDetailSectionId === repo.id
                        return (
                          <button
                            key={repo.id}
                            type="button"
                            aria-current={isActive ? 'page' : undefined}
                            onClick={() => handleSelectProjectSection(repo.id)}
                            className={cn(
                              'flex min-h-8 w-full items-center rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                              isActive
                                ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                            )}
                          >
                            <span className="truncate">{repo.title}</span>
                          </button>
                        )
                      })
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </nav>

        <div className="shrink-0 space-y-1 border-t border-border bg-harpia-canvas p-2">
          <button
            type="button"
            aria-current={!isProjectMode && activeHubId === 'harpia-cli' ? 'page' : undefined}
            onClick={() => handleSelectHub('harpia-cli')}
            className={cn(
              'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
              !isProjectMode && activeHubId === 'harpia-cli'
                ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            )}
          >
            <Terminal
              aria-hidden="true"
              className={cn(
                'size-4 shrink-0',
                !isProjectMode && activeHubId === 'harpia-cli'
                  ? 'text-harpia-rust-ink'
                  : 'text-muted-foreground'
              )}
            />
            <span className="min-w-0 flex-1 truncate">CLI &amp; MCP</span>
          </button>

          {import.meta.env.DEV ? (
            <button
              type="button"
              aria-current={!isProjectMode && activeHubId === 'logs-metrics' ? 'page' : undefined}
              onClick={handleSelectLogsMetrics}
              className={cn(
                'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                !isProjectMode && activeHubId === 'logs-metrics'
                  ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              )}
            >
              <Activity
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0',
                  !isProjectMode && activeHubId === 'logs-metrics'
                    ? 'text-harpia-rust-ink'
                    : 'text-muted-foreground'
                )}
              />
              <span className="min-w-0 flex-1 truncate">Logs &amp; Metrics</span>
              <span className="rounded-md border border-harpia-rust-ring bg-harpia-rust-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-harpia-rust-ink">
                DEV
              </span>
            </button>
          ) : null}
        </div>
      </aside>

      {/* Main Content Area */}
      <main
        data-settings-card=""
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-border px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
            <SlidersHorizontal aria-hidden="true" className="size-3.5 shrink-0" />
            <span>Settings</span>
            <span aria-hidden="true">/</span>
            {isProjectMode ? (
              <>
                <span>Projects</span>
                {activeProjectMeta ? (
                  <>
                    <span aria-hidden="true">/</span>
                    <span className="truncate font-medium text-foreground">
                      {activeProjectMeta.title}
                    </span>
                  </>
                ) : null}
              </>
            ) : activeHubId === 'harpia-cli' ? (
              <span className="truncate font-medium text-foreground">CLI &amp; MCP</span>
            ) : activeHubId === 'logs-metrics' ? (
              <span className="truncate font-medium text-foreground">Logs &amp; Metrics</span>
            ) : activeHubId === 'quick-setup' ? (
              <span className="truncate font-medium text-foreground">{activeHub.title}</span>
            ) : (
              <>
                <span className="truncate">{activeHub.title}</span>
                {activeSectionMeta ? (
                  <>
                    <span aria-hidden="true">/</span>
                    <span className="truncate font-medium text-foreground">
                      {activeSectionMeta.title}
                    </span>
                  </>
                ) : null}
              </>
            )}
          </div>
        </header>

        <div
          ref={interactions.setContentScrollNode}
          className="min-h-0 flex-1 overflow-y-auto px-4 py-5 pb-16 sm:px-6 sm:py-6 [scrollbar-gutter:stable]"
        >
          <div
            className={cn(
              'mx-auto w-full space-y-6',
              activeHubId === 'logs-metrics' ? 'max-w-[980px]' : 'max-w-[840px]'
            )}
          >
            {isProjectMode ? (
              <Suspense fallback={<SettingsPaneFallback />}>
                <LazySettingsDetailSections context={context} sectionId={activeDetailSectionId} />
              </Suspense>
            ) : activeHubId === 'harpia-cli' ? (
              <HarpiaCliSettingsPage />
            ) : import.meta.env.DEV && activeHubId === 'logs-metrics' && LazyLogsMetricsPane ? (
              <Suspense fallback={<SettingsPaneFallback />}>
                <LazyLogsMetricsPane />
              </Suspense>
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
                  onOpenHubDetail={handleSelectChildSection}
                />
              </>
            ) : (
              <Suspense fallback={<SettingsPaneFallback />}>
                <LazySettingsDetailSections context={context} sectionId={activeDetailSectionId} />
              </Suspense>
            )}
          </div>
        </div>
      </main>
    </div>
  )
}
