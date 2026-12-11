import { Suspense, lazy, startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  ArrowLeft,
  ChevronRight,
  Command,
  FolderGit2,
  Plug,
  Search,
  SlidersHorizontal,
  X
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store/index'
import { useOptionalShortcutLabel } from '@/lib/keyboard/useShortcutLabel'
import { openCommandPalette } from '@/lib/app-commands/global-shortcut-actions'
import type { SettingsRenderContext } from '../page/settings-render-context'
import {
  rankSettingsSearchResults,
  SETTINGS_SEARCH_RESULT_LIMIT,
  type SettingsSearchResult
} from '../navigation/settings-search-results'
import {
  getAvailableSectionsForHub,
  getHubById,
  HARPIA_FEATURE_HUBS,
  isProjectOrBotSection,
  resolveHubIdForSection,
  SETTINGS_HUB_DEFINITIONS,
  type SettingsHubId
} from './settings-hubs'
import {
  DelayedSettingsPaneSkeleton,
  resolveSettingsSkeletonVariant
} from './SettingsSkeletons'

const loadQuickSetupPanel = () =>
  import('./SettingsQuickControls').then((m) => ({ default: m.SettingsQuickSetupPanel }))
const loadHarpiaCliPage = () =>
  import('../cli/HarpiaCliSettingsPage').then((m) => ({ default: m.HarpiaCliSettingsPage }))
const loadHarpiaHubPage = () =>
  import('../harpia-hub/HarpiaHubSettingsPane').then((m) => ({
    default: m.HarpiaHubSettingsPane
  }))
const loadDesignStudioPage = () =>
  import('../design-studio/DesignStudioSettingsPane').then((m) => ({
    default: m.DesignStudioSettingsPane
  }))
const loadMcpPluginsPage = () =>
  import('../plugins/McpPluginsHubPage').then((m) => ({ default: m.McpPluginsHubPage }))
const loadSettingsDetailSections = () =>
  import('./SettingsDetailSections').then((m) => ({ default: m.SettingsDetailSections }))
const loadLogsMetricsPane = () => import('./LogsMetricsPane')

declare const __HARPIA_CHANNEL__: string | undefined
const HARPIA_CHANNEL = typeof __HARPIA_CHANNEL__ === 'string' ? __HARPIA_CHANNEL__ : 'prod'
const SHOW_LOGS_METRICS =
  import.meta.env.DEV || HARPIA_CHANNEL === 'dev' || HARPIA_CHANNEL === 'preview'

const LazyQuickSetupPanel = lazy(loadQuickSetupPanel)
const LazyHarpiaCliSettingsPage = lazy(loadHarpiaCliPage)
const LazyHarpiaHubSettingsPane = lazy(loadHarpiaHubPage)
const LazyDesignStudioSettingsPane = lazy(loadDesignStudioPage)
const LazyMcpPluginsHubPage = lazy(loadMcpPluginsPage)
const LazySettingsDetailSections = lazy(loadSettingsDetailSections)
const LazyLogsMetricsPane = SHOW_LOGS_METRICS ? lazy(loadLogsMetricsPane) : null

function prefetchHubChunk(hubId: SettingsHubId, firstSectionId?: string): void {
  if (hubId === 'quick-setup') {
    void loadQuickSetupPanel().catch(() => {})
    return
  }
  if (hubId === 'harpia-hub') {
    void loadHarpiaHubPage().catch(() => {})
    return
  }
  if (hubId === 'design-studio') {
    void loadDesignStudioPage().catch(() => {})
    return
  }
  if (hubId === 'harpia-cli') {
    void loadHarpiaCliPage().catch(() => {})
    return
  }
  if (hubId === 'mcp-plugins') {
    void loadMcpPluginsPage().catch(() => {})
    return
  }
  if (hubId === 'logs-metrics' && SHOW_LOGS_METRICS) {
    void loadLogsMetricsPane().catch(() => {})
    return
  }
  void import('./SettingsDetailSections')
    .then((m) => {
      if (firstSectionId) {
        m.prefetchSettingsSectionGroup(firstSectionId)
      }
    })
    .catch(() => {})
}

function prefetchDetailSection(sectionId: string): void {
  void import('./SettingsDetailSections')
    .then((m) => {
      m.prefetchSettingsSectionGroup(sectionId)
    })
    .catch(() => {})
}

type SettingsHubShellProps = {
  context: SettingsRenderContext
}

export function SettingsHubShell({ context }: SettingsHubShellProps): React.JSX.Element {
  const { model, interactions, navigation, actions, view } = context
  const searchQuery = useAppStore((state) => state.settingsSearchInputQuery)
  const setSearchQuery = useAppStore((state) => state.setSettingsSearchQuery)
  const deferredQuery = useDeferredValue(searchQuery)
  const shortcutsHubShortcut = useOptionalShortcutLabel('app.shortcuts')
  const commandPaletteShortcut = useOptionalShortcutLabel('app.commandPalette')

  const initialTargetSection =
    model.settingsNavigationTarget?.pane ?? model.activeSectionId
  const initialHub: SettingsHubId =
    model.settingsNavigationTarget != null
      ? (resolveHubIdForSection(initialTargetSection) ?? 'quick-setup')
      : 'quick-setup'

  const [activeHubId, setActiveHubId] = useState<SettingsHubId>(initialHub)
  const [openHubId, setOpenHubId] = useState<SettingsHubId | null>(
    initialHub !== 'quick-setup' &&
      initialHub !== 'logs-metrics' &&
      initialHub !== 'harpia-hub' &&
      initialHub !== 'design-studio' &&
      initialHub !== 'harpia-cli' &&
      initialHub !== 'secrets-vault' &&
      initialHub !== 'agent-policy' &&
      initialHub !== 'ai-memory' &&
      initialHub !== 'global-rules' &&
      initialHub !== 'orchestration' &&
      initialHub !== 'shortcuts'
      ? initialHub
      : null
  )
  const [projectsOpen, setProjectsOpen] = useState<boolean>(
    isProjectOrBotSection(initialTargetSection)
  )
  const [activeDetailSectionId, setActiveDetailSectionId] = useState<string>(
    initialTargetSection || 'agents'
  )
  const [isProjectMode, setIsProjectMode] = useState<boolean>(
    isProjectOrBotSection(initialTargetSection)
  )
  const [mcpPluginsView, setMcpPluginsView] = useState<'plugins' | 'mcp'>(
    initialTargetSection === 'mcp-servers' ? 'mcp' : 'plugins'
  )
  // Keep sidebar active highlight & accordion state urgent while deferring heavy right-pane switches.
  const paneTarget = useMemo(
    () => ({
      activeHubId,
      activeDetailSectionId,
      isProjectMode,
      mcpPluginsView
    }),
    [activeDetailSectionId, activeHubId, isProjectMode, mcpPluginsView]
  )
  const deferredPane = useDeferredValue(paneTarget)
  const lastConsumedNavTickRef = useRef<number>(model.pendingNavRequestTick)
  const lastConsumedTargetRef = useRef(model.settingsNavigationTarget)
  const pendingDirectHubNavRef = useRef<{ expectedTick: number; activeSectionAtNav: string } | null>(
    model.settingsNavigationTarget &&
      resolveHubIdForSection(model.settingsNavigationTarget.pane) !== null
      ? {
          expectedTick: model.pendingNavRequestTick + 1,
          activeSectionAtNav: model.activeSectionId
        }
      : null
  )

  useEffect(() => {
    const tickAdvanced = model.pendingNavRequestTick > lastConsumedNavTickRef.current
    const targetChanged =
      model.settingsNavigationTarget != null &&
      model.settingsNavigationTarget !== lastConsumedTargetRef.current
    if (!tickAdvanced && !targetChanged) {
      return
    }
    lastConsumedNavTickRef.current = model.pendingNavRequestTick
    lastConsumedTargetRef.current = model.settingsNavigationTarget

    const directNavPane =
      targetChanged &&
      model.settingsNavigationTarget &&
      resolveHubIdForSection(model.settingsNavigationTarget.pane) !== null
        ? model.settingsNavigationTarget.pane
        : null

    if (directNavPane) {
      pendingDirectHubNavRef.current = {
        expectedTick: model.pendingNavRequestTick + 1,
        activeSectionAtNav: model.activeSectionId
      }
    } else if (
      tickAdvanced &&
      pendingDirectHubNavRef.current &&
      model.pendingNavRequestTick === pendingDirectHubNavRef.current.expectedTick &&
      model.activeSectionId === pendingDirectHubNavRef.current.activeSectionAtNav
    ) {
      pendingDirectHubNavRef.current = null
      return
    } else if (tickAdvanced) {
      pendingDirectHubNavRef.current = null
    }

    const targetSectionId = directNavPane ?? model.activeSectionId
    if (!targetSectionId) {
      return
    }

    if (isProjectOrBotSection(targetSectionId)) {
      setIsProjectMode(true)
      setProjectsOpen(true)
      setActiveDetailSectionId(targetSectionId)
      return
    }
    const mappedHub = resolveHubIdForSection(targetSectionId)
    if (mappedHub) {
      setIsProjectMode(false)
      setActiveHubId(mappedHub)
      setActiveDetailSectionId(targetSectionId)
      if (mappedHub === 'mcp-plugins') {
        setMcpPluginsView(targetSectionId === 'mcp-servers' ? 'mcp' : 'plugins')
      }
      if (
        mappedHub !== 'quick-setup' &&
        mappedHub !== 'logs-metrics' &&
        mappedHub !== 'harpia-hub' &&
        mappedHub !== 'design-studio' &&
        mappedHub !== 'harpia-cli' &&
        mappedHub !== 'secrets-vault' &&
        mappedHub !== 'agent-policy' &&
        mappedHub !== 'ai-memory' &&
        mappedHub !== 'global-rules' &&
        mappedHub !== 'orchestration' &&
        mappedHub !== 'shortcuts'
      ) {
        setOpenHubId(mappedHub)
      }
    }
  }, [model.activeSectionId, model.pendingNavRequestTick, model.settingsNavigationTarget])

  const sectionsByHub = useMemo(() => {
    const map = new Map<SettingsHubId, ReturnType<typeof getAvailableSectionsForHub>>()
    for (const hub of [...SETTINGS_HUB_DEFINITIONS, ...HARPIA_FEATURE_HUBS]) {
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

  const handleSelectHarpiaHub = useCallback(() => {
    setIsProjectMode(false)
    setActiveHubId('harpia-hub')
    setOpenHubId(null)
  }, [])

  const handleSelectDesignStudio = useCallback(() => {
    setIsProjectMode(false)
    setActiveHubId('design-studio')
    setOpenHubId(null)
  }, [])

  const handleSelectHarpiaCli = useCallback(() => {
    setIsProjectMode(false)
    setActiveHubId('harpia-cli')
    setOpenHubId(null)
  }, [])

  const handleOpenHub = useCallback(
    (hubId: SettingsHubId) => {
      setIsProjectMode(false)
      setActiveHubId(hubId)
      if (hubId === 'mcp-plugins') {
        setOpenHubId('mcp-plugins')
        return
      }
      const sections = sectionsByHub.get(hubId) ?? []
      if (sections.length === 1) {
        setOpenHubId(null)
        setActiveDetailSectionId(sections[0].id)
        startTransition(() => {
          void actions.scrollToSection(sections[0].id)
        })
      } else if (sections.length > 1) {
        setOpenHubId(hubId)
        setActiveDetailSectionId(sections[0].id)
        startTransition(() => {
          void actions.scrollToSection(sections[0].id)
        })
      } else {
        setOpenHubId(null)
      }
    },
    [actions, sectionsByHub]
  )

  const handleToggleMcpPlugins = useCallback(() => {
    if (openHubId === 'mcp-plugins') {
      setOpenHubId(null)
      return
    }
    setOpenHubId('mcp-plugins')
    setProjectsOpen(false)
    setIsProjectMode(false)
    setActiveHubId('mcp-plugins')
  }, [openHubId])

  const handleSelectMcpPluginsView = useCallback((viewId: 'plugins' | 'mcp') => {
    setIsProjectMode(false)
    setActiveHubId('mcp-plugins')
    setOpenHubId('mcp-plugins')
    setMcpPluginsView(viewId)
  }, [])

  const handleSelectLogsMetrics = useCallback(() => {
    setIsProjectMode(false)
    setActiveHubId('logs-metrics')
    setOpenHubId(null)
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
        startTransition(() => {
          void actions.scrollToSection(target)
        })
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
      startTransition(() => {
        void actions.scrollToSection(nextSectionId)
      })
    },
    [actions, activeDetailSectionId, activeHubId, isProjectMode, openHubId, sectionsByHub]
  )

  const handleSelectChildSection = useCallback(
    (hubId: SettingsHubId, sectionId: string) => {
      setIsProjectMode(false)
      setActiveHubId(hubId)
      setOpenHubId(hubId)
      setActiveDetailSectionId(sectionId)
      startTransition(() => {
        void actions.scrollToSection(sectionId)
      })
    },
    [actions]
  )

  const handleSelectProjectSection = useCallback(
    (sectionId: string) => {
      setIsProjectMode(true)
      setProjectsOpen(true)
      setOpenHubId(null)
      setActiveDetailSectionId(sectionId)
      startTransition(() => {
        void actions.scrollToSection(sectionId)
      })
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
        if (mappedHub === 'mcp-plugins') {
          setMcpPluginsView(targetSectionId === 'mcp-servers' ? 'mcp' : 'plugins')
        }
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
        className="flex w-[216px] shrink-0 flex-col border-r border-border bg-sidebar sm:w-[244px] lg:w-[276px] xl:w-[292px]"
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
          <kbd
            aria-hidden="true"
            className="rounded border border-border bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
          >
            Esc
          </kbd>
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
              <div className="space-y-1">
                {SETTINGS_HUB_DEFINITIONS.slice(0, 1).map((hub) => {
                  const Icon = hub.icon
                  const isActive = !isProjectMode && activeHubId === hub.id
                  return (
                    <button
                      key={hub.id}
                      type="button"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={handleSelectQuickSetup}
                      onMouseEnter={() => prefetchHubChunk('quick-setup')}
                      onFocus={() => prefetchHubChunk('quick-setup')}
                      className={cn(
                        'flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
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

              {/* Exclusive Harpia Features */}
              <div className="space-y-0.5 border-t border-border pt-2.5">
                <p className="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  Harpia Features
                </p>
                {HARPIA_FEATURE_HUBS.map((hub) => {
                  const Icon = hub.icon
                  const isActiveHub = !isProjectMode && activeHubId === hub.id

                  if (hub.id === 'harpia-hub' || hub.id === 'design-studio') {
                    const isDesignStudio = hub.id === 'design-studio'
                    return (
                      <button
                        key={hub.id}
                        type="button"
                        aria-current={isActiveHub ? 'page' : undefined}
                        onClick={
                          isDesignStudio ? handleSelectDesignStudio : handleSelectHarpiaHub
                        }
                        onMouseEnter={() => prefetchHubChunk(hub.id)}
                        onFocus={() => prefetchHubChunk(hub.id)}
                        className={cn(
                          'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                          isActiveHub
                            ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                            : 'font-medium text-foreground/85 hover:bg-muted hover:text-foreground'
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
                      </button>
                    )
                  }

                  if (hub.id === 'harpia-cli') {
                    return (
                      <button
                        key={hub.id}
                        type="button"
                        aria-current={isActiveHub ? 'page' : undefined}
                        onClick={handleSelectHarpiaCli}
                        onMouseEnter={() => prefetchHubChunk('harpia-cli')}
                        onFocus={() => prefetchHubChunk('harpia-cli')}
                        className={cn(
                          'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                          isActiveHub
                            ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                            : 'font-medium text-foreground/85 hover:bg-muted hover:text-foreground'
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
                      </button>
                    )
                  }

                  if (hub.id === 'mcp-plugins') {
                    const isExpanded = openHubId === 'mcp-plugins'
                    return (
                      <div key={hub.id}>
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          aria-controls="settings-hub-panel-mcp-plugins"
                          onClick={handleToggleMcpPlugins}
                          onMouseEnter={() => prefetchHubChunk('mcp-plugins')}
                          onFocus={() => prefetchHubChunk('mcp-plugins')}
                          className={cn(
                            'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                            isActiveHub
                              ? 'font-semibold text-foreground hover:bg-muted'
                              : 'font-medium text-foreground/85 hover:bg-muted hover:text-foreground'
                          )}
                        >
                          <Plug
                            aria-hidden="true"
                            className={cn(
                              'size-4 shrink-0',
                              isActiveHub ? 'text-harpia-rust-ink' : 'text-muted-foreground'
                            )}
                          />
                          <span className="min-w-0 flex-1 truncate">{hub.title}</span>
                          <ChevronRight
                            aria-hidden="true"
                            className={cn(
                              'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                              isExpanded && 'rotate-90 text-foreground'
                            )}
                          />
                        </button>

                        {isExpanded ? (
                          <div
                            id="settings-hub-panel-mcp-plugins"
                            className="my-1 ml-[18px] space-y-0.5 border-l border-border pl-2.5"
                          >
                            {(
                              [
                                { id: 'plugins', label: 'Plugins' },
                                { id: 'mcp', label: 'MCP Servers' }
                              ] as const
                            ).map((item) => {
                              const isSelected = isActiveHub && mcpPluginsView === item.id
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  aria-current={isSelected ? 'page' : undefined}
                                  onClick={() => handleSelectMcpPluginsView(item.id)}
                                  className={cn(
                                    'flex min-h-8 w-full items-center rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                                    isSelected
                                      ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                                  )}
                                >
                                  <span className="truncate">{item.label}</span>
                                </button>
                              )
                            })}
                          </div>
                        ) : null}
                      </div>
                    )
                  }

                  const sections = sectionsByHub.get(hub.id) ?? []
                  if (sections.length === 0) {
                    return null
                  }
                  const hasChildren = sections.length > 1
                  const isExpanded = hasChildren && openHubId === hub.id
                  const panelId = `settings-hub-panel-${hub.id}`

                  return (
                    <div key={hub.id}>
                      <button
                        type="button"
                        aria-expanded={hasChildren ? isExpanded : undefined}
                        aria-controls={hasChildren ? panelId : undefined}
                        aria-current={!hasChildren && isActiveHub ? 'page' : undefined}
                        onClick={() => handleToggleHub(hub.id)}
                        onMouseEnter={() => prefetchHubChunk(hub.id, sections[0]?.id)}
                        onFocus={() => prefetchHubChunk(hub.id, sections[0]?.id)}
                        className={cn(
                          'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
                          !hasChildren && isActiveHub
                            ? 'bg-harpia-rust-soft font-medium text-foreground ring-1 ring-harpia-rust-ring'
                            : isActiveHub
                              ? 'font-semibold text-foreground hover:bg-muted'
                              : 'font-medium text-foreground/85 hover:bg-muted hover:text-foreground'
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
                        {hub.id === 'shortcuts' && shortcutsHubShortcut ? (
                          <kbd className="shrink-0 rounded border border-border bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {shortcutsHubShortcut}
                          </kbd>
                        ) : null}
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
                                onMouseEnter={() => prefetchDetailSection(section.id)}
                                onFocus={() => prefetchDetailSection(section.id)}
                                className={cn(
                                  'flex min-h-8 w-full items-center rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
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

              {/* Focused Accordion Configuration Hubs */}
              <div className="space-y-0.5 border-t border-border pt-2.5">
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
                        onMouseEnter={() => prefetchHubChunk(hub.id, sections[0]?.id)}
                        onFocus={() => prefetchHubChunk(hub.id, sections[0]?.id)}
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
                        {hub.id === 'shortcuts' && shortcutsHubShortcut ? (
                          <kbd className="shrink-0 rounded border border-border bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {shortcutsHubShortcut}
                          </kbd>
                        ) : null}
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
                                onMouseEnter={() => prefetchDetailSection(section.id)}
                                onFocus={() => prefetchDetailSection(section.id)}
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
                            onMouseEnter={() => prefetchDetailSection(repo.id)}
                            onFocus={() => prefetchDetailSection(repo.id)}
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

        {SHOW_LOGS_METRICS ? (
          <div className="shrink-0 border-t border-border bg-sidebar p-2">
            <button
              type="button"
              aria-current={!isProjectMode && activeHubId === 'logs-metrics' ? 'page' : undefined}
              onClick={handleSelectLogsMetrics}
              onMouseEnter={() => prefetchHubChunk('logs-metrics')}
              onFocus={() => prefetchHubChunk('logs-metrics')}
              className={cn(
                'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust motion-reduce:transition-none',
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
                {HARPIA_CHANNEL === 'preview' ? 'PREVIEW' : 'DEV'}
              </span>
            </button>
          </div>
        ) : null}
      </aside>

      {/* Main Content Area */}
      <main
        data-settings-card=""
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-border px-4 sm:px-6">
          <nav
            aria-label="Breadcrumb"
            className="flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground"
          >
            <SlidersHorizontal aria-hidden="true" className="size-3.5 shrink-0" />
            <span>Settings</span>
            <span aria-hidden="true">/</span>
            {isProjectMode ? (
              <>
                <span>Projects</span>
                {activeProjectMeta ? (
                  <>
                    <span aria-hidden="true">/</span>
                    <span
                      aria-current="page"
                      className="truncate font-medium text-foreground"
                    >
                      {activeProjectMeta.title}
                    </span>
                  </>
                ) : null}
              </>
            ) : activeHubId === 'mcp-plugins' ? (
              <>
                <span className="truncate">MCP &amp; Plugins</span>
                <span aria-hidden="true">/</span>
                <span aria-current="page" className="truncate font-medium text-foreground">
                  {mcpPluginsView === 'plugins' ? 'Plugins' : 'MCP Servers'}
                </span>
              </>
            ) : activeHubId === 'harpia-hub' ? (
              <span aria-current="page" className="truncate font-medium text-foreground">
                Harpia Hub
              </span>
            ) : activeHubId === 'design-studio' ? (
              <span aria-current="page" className="truncate font-medium text-foreground">
                Design &amp; DB Studio
              </span>
            ) : activeHubId === 'harpia-cli' ? (
              <span aria-current="page" className="truncate font-medium text-foreground">
                Harpia CLI
              </span>
            ) : activeHubId === 'logs-metrics' ? (
              <span aria-current="page" className="truncate font-medium text-foreground">
                Logs &amp; Metrics
              </span>
            ) : activeHubId === 'quick-setup' || activeHubSections.length <= 1 ? (
              <span aria-current="page" className="truncate font-medium text-foreground">
                {activeHub.title}
              </span>
            ) : (
              <>
                <span className="truncate">{activeHub.title}</span>
                {activeSectionMeta ? (
                  <>
                    <span aria-hidden="true">/</span>
                    <span aria-current="page" className="truncate font-medium text-foreground">
                      {activeSectionMeta.title}
                    </span>
                  </>
                ) : null}
              </>
            )}
          </nav>
          <button
            type="button"
            onClick={openCommandPalette}
            className="inline-flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-harpia-rust-ring/70 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-harpia-rust"
            title="Open Command Palette"
          >
            <Command aria-hidden="true" className="size-3.5 text-harpia-rust-ink" />
            <span className="hidden sm:inline">Command Palette</span>
            {commandPaletteShortcut ? (
              <kbd className="rounded border border-border bg-background/90 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {commandPaletteShortcut}
              </kbd>
            ) : null}
          </button>
        </header>

        <div
          ref={interactions.setContentScrollNode}
          className="min-h-0 flex-1 overflow-y-auto px-4 py-5 pb-16 sm:px-6 sm:py-6 [scrollbar-gutter:stable]"
        >
          <div
            className={cn(
              'mx-auto w-full space-y-6',
              activeHubId === 'logs-metrics' || activeHubId === 'harpia-cli'
                ? 'max-w-[1200px]'
                : activeHubId === 'shortcuts' ||
                    activeHubId === 'harpia-hub' ||
                    activeHubId === 'design-studio'
                  ? 'max-w-[1120px]'
                  : 'max-w-[1060px]'
            )}
          >
            {deferredPane.isProjectMode ? (
              <Suspense
                fallback={
                  <DelayedSettingsPaneSkeleton variant="form" label="Loading project settings" />
                }
              >
                <LazySettingsDetailSections
                  context={context}
                  sectionId={deferredPane.activeDetailSectionId}
                />
              </Suspense>
            ) : deferredPane.activeHubId === 'harpia-hub' ? (
              <Suspense
                fallback={
                  <DelayedSettingsPaneSkeleton variant="form" label="Loading Harpia Hub" />
                }
              >
                <LazyHarpiaHubSettingsPane />
              </Suspense>
            ) : deferredPane.activeHubId === 'design-studio' ? (
              <Suspense
                fallback={
                  <DelayedSettingsPaneSkeleton variant="form" label="Loading Design & DB Studio" />
                }
              >
                <LazyDesignStudioSettingsPane />
              </Suspense>
            ) : deferredPane.activeHubId === 'mcp-plugins' ? (
              <Suspense
                fallback={
                  <DelayedSettingsPaneSkeleton
                    variant={deferredPane.mcpPluginsView === 'mcp' ? 'mcp' : 'plugins'}
                    label={
                      deferredPane.mcpPluginsView === 'mcp'
                        ? 'Loading MCP servers'
                        : 'Loading plugins'
                    }
                  />
                }
              >
                <LazyMcpPluginsHubPage activeView={deferredPane.mcpPluginsView} />
              </Suspense>
            ) : deferredPane.activeHubId === 'harpia-cli' ? (
              <Suspense
                fallback={
                  <DelayedSettingsPaneSkeleton variant="cli" label="Loading Harpia CLI" />
                }
              >
                <LazyHarpiaCliSettingsPage />
              </Suspense>
            ) : SHOW_LOGS_METRICS &&
              deferredPane.activeHubId === 'logs-metrics' &&
              LazyLogsMetricsPane ? (
              <Suspense
                fallback={
                  <DelayedSettingsPaneSkeleton
                    variant="metrics"
                    label="Loading logs and metrics"
                  />
                }
              >
                <LazyLogsMetricsPane />
              </Suspense>
            ) : deferredPane.activeHubId === 'quick-setup' ? (
              <>
                <div className="space-y-1">
                  <h1 className="text-xl font-semibold tracking-tight text-foreground">
                    {getHubById('quick-setup').title}
                  </h1>
                  <p className="text-sm text-muted-foreground">
                    Essentials first. Everything else lives in the sidebar.
                  </p>
                </div>
                <Suspense
                  fallback={
                    <DelayedSettingsPaneSkeleton
                      variant="quick-setup"
                      label="Loading quick setup"
                    />
                  }
                >
                  <LazyQuickSetupPanel
                    context={context}
                    onOpenHub={handleOpenHub}
                    onOpenHubDetail={handleSelectChildSection}
                  />
                </Suspense>
              </>
            ) : (
              <Suspense
                fallback={
                  <DelayedSettingsPaneSkeleton
                    variant={resolveSettingsSkeletonVariant(deferredPane.activeDetailSectionId)}
                    label="Loading settings section"
                  />
                }
              >
                <LazySettingsDetailSections
                  context={context}
                  sectionId={deferredPane.activeDetailSectionId}
                />
              </Suspense>
            )}
          </div>
        </div>
      </main>
    </div>
  )
}
