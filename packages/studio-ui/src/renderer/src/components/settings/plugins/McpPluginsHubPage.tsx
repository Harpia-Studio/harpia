import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  DiscoveredPluginInfo,
  GlobalDiscoveredMcpServer,
  GlobalDiscoverySnapshot,
  McpServerRecord,
  PluginRecord,
  PluginSourceRecord
} from '@harpia/protocol'
import {
  Check,
  ChevronRight,
  FolderGit2,
  Loader2,
  Package,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'
import { Skeleton, TopProgressBar } from '@/components/ui/skeleton'
import { SettingsPaneSkeleton } from '../redesign/SettingsSkeletons'
import { AddPluginModal } from './AddPluginModal'
import { AddMcpServerModal, type ParsedMcpServerInput } from './AddMcpServerModal'

type McpPluginsHubPageProps = {
  activeView: 'plugins' | 'mcp'
}

type UnifiedPluginGroup = {
  key: string
  sourceId: string | null
  name: string
  location: string
  badge: string
  commitSha: string | null
  isDetectedOnly: boolean
  plugins: DiscoveredPluginInfo[]
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`
}

export function McpPluginsHubPage({ activeView }: McpPluginsHubPageProps): React.JSX.Element {
  const transport = useHarpiaTransport()
  const [sources, setSources] = useState<PluginSourceRecord[]>([])
  const [installedRecords, setInstalledRecords] = useState<PluginRecord[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([])
  const [discovered, setDiscovered] = useState<GlobalDiscoverySnapshot>({
    sources: [],
    standaloneSkills: [],
    mcpServers: []
  })
  const [hasLoaded, setHasLoaded] = useState(false)
  const [standaloneOpen, setStandaloneOpen] = useState(false)
  const [addPluginOpen, setAddPluginOpen] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  // Search & skill disclosure
  const [pluginQuery, setPluginQuery] = useState('')
  const [expandedPlugins, setExpandedPlugins] = useState<Set<string>>(() => new Set())

  // Add MCP server modal state
  const [addMcpOpen, setAddMcpOpen] = useState(false)
  const [mcpModalError, setMcpModalError] = useState<string | null>(null)

  // Clear banners and pending delete confirmations when switching sidebar sub-views.
  useEffect(() => {
    setError(null)
    setNotice(null)
    setConfirmingKey(null)
  }, [activeView])

  // Auto-reset two-step destructive confirmation after 3.5s.
  useEffect(() => {
    if (!confirmingKey) return
    const timer = window.setTimeout(() => setConfirmingKey(null), 3500)
    return () => window.clearTimeout(timer)
  }, [confirmingKey])

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg)
    window.setTimeout(() => setNotice((curr) => (curr === msg ? null : curr)), 2600)
  }, [])

  const loadAll = useCallback(async () => {
    if (!transport) return
    setLoading(true)
    setError(null)
    try {
      const [srcRes, pluginRes, mcpRes, discRes] = await Promise.all([
        transport.call<PluginSourceRecord[]>('plugin.source.list', {}).catch(() => []),
        transport.call<PluginRecord[]>('plugin.list', {}).catch(() => []),
        transport.call<McpServerRecord[]>('mcp.server.list', {}).catch(() => []),
        transport
          .call<GlobalDiscoverySnapshot>('extensions.discoverGlobal', {})
          .catch(() => ({ sources: [], standaloneSkills: [], mcpServers: [] }))
      ])
      setSources(Array.isArray(srcRes) ? srcRes : [])
      setInstalledRecords(Array.isArray(pluginRes) ? pluginRes : [])
      setMcpServers(Array.isArray(mcpRes) ? mcpRes : [])
      setDiscovered({
        sources: Array.isArray(discRes?.sources) ? discRes.sources : [],
        standaloneSkills: Array.isArray(discRes?.standaloneSkills)
          ? discRes.standaloneSkills
          : [],
        mcpServers: Array.isArray(discRes?.mcpServers) ? discRes.mcpServers : []
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
      setHasLoaded(true)
    }
  }, [transport])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const managedPluginIds = useMemo(
    () => new Set(installedRecords.map((r) => r.id)),
    [installedRecords]
  )

  const detectedUnmanagedMcps = useMemo<GlobalDiscoveredMcpServer[]>(() => {
    const managedNames = new Set(mcpServers.map((m) => m.name.toLowerCase()))
    return discovered.mcpServers.filter((m) => !managedNames.has(m.name.toLowerCase()))
  }, [discovered.mcpServers, mcpServers])

  const groups = useMemo<UnifiedPluginGroup[]>(() => {
    const out: UnifiedPluginGroup[] = []
    for (const src of sources) {
      out.push({
        key: `src:${src.id}`,
        sourceId: src.id,
        name: src.name,
        location: src.location,
        badge: src.kind === 'git' ? 'Git' : 'Local',
        commitSha: src.commitSha ? src.commitSha.slice(0, 7) : null,
        isDetectedOnly: false,
        plugins: src.plugins ?? []
      })
    }
    for (const src of discovered.sources) {
      if (src.managedByHarpia) continue
      out.push({
        key: `det:${src.localPath}`,
        sourceId: null,
        name: src.name,
        location: src.localPath,
        badge: 'Auto-detected',
        commitSha: null,
        isDetectedOnly: true,
        plugins: src.plugins ?? []
      })
    }
    return out
  }, [discovered.sources, sources])

  const filteredGroups = useMemo(() => {
    const q = pluginQuery.trim().toLowerCase()
    if (!q) return groups
    return groups
      .map((group) => {
        const groupMatches =
          group.name.toLowerCase().includes(q) || group.location.toLowerCase().includes(q)
        const matchingPlugins = groupMatches
          ? group.plugins
          : group.plugins.filter(
              (p) =>
                p.name.toLowerCase().includes(q) ||
                (p.displayName ?? '').toLowerCase().includes(q) ||
                (p.description ?? '').toLowerCase().includes(q) ||
                p.skills.some((s) => s.name.toLowerCase().includes(q))
            )
        return { ...group, plugins: matchingPlugins }
      })
      .filter((g) => g.plugins.length > 0 || g.name.toLowerCase().includes(q))
  }, [groups, pluginQuery])

  const activePluginsCount = useMemo(
    () => groups.reduce((acc, g) => acc + g.plugins.filter((p) => p.installed).length, 0),
    [groups]
  )
  const totalMcpCount = mcpServers.length + detectedUnmanagedMcps.length

  const toggleExpanded = useCallback((id: string) => {
    setExpandedPlugins((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleAddRepoFromModal = async (location: string): Promise<boolean> => {
    if (!transport) return false
    setBusyKey('add-source')
    setModalError(null)
    try {
      const added = await transport.call<PluginSourceRecord>('plugin.source.add', {
        location,
        name: null
      })
      await loadAll()
      flashNotice(`Added ${added.name} (${pluralize(added.plugins.length, 'plugin', 'plugins')})`)
      return true
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusyKey(null)
    }
  }

  const handleSyncSource = async (sourceId: string, name: string) => {
    if (!transport) return
    setBusyKey(`sync:${sourceId}`)
    setError(null)
    try {
      await transport.call('plugin.source.sync', { sourceId })
      await loadAll()
      flashNotice(`Synced ${name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleRemoveSource = async (sourceId: string, name: string) => {
    const key = `rm-src:${sourceId}`
    if (confirmingKey !== key) {
      setConfirmingKey(key)
      return
    }
    setConfirmingKey(null)
    if (!transport) return
    setBusyKey(key)
    setError(null)
    try {
      await transport.call('plugin.source.remove', { sourceId })
      await loadAll()
      flashNotice(`Removed ${name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleInstallPlugin = async (group: UnifiedPluginGroup, plugin: DiscoveredPluginInfo) => {
    if (!transport) return
    setBusyKey(`install:${plugin.id}`)
    setError(null)
    try {
      let targetSourceId = group.sourceId ?? plugin.sourceId
      if (group.isDetectedOnly) {
        const added = await transport.call<PluginSourceRecord>('plugin.source.add', {
          location: group.location,
          name: group.name
        })
        targetSourceId = added.id
      }
      await transport.call('plugin.installFromSource', {
        sourceId: targetSourceId,
        pluginName: plugin.name,
        syncToAgents: true
      })
      await loadAll()
      flashNotice(`Installed ${plugin.displayName || plugin.name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleTogglePlugin = async (pluginId: string, enabled: boolean) => {
    if (!transport) return
    setBusyKey(`toggle:${pluginId}`)
    setError(null)
    try {
      await transport.call('plugin.toggle', { pluginId, enabled })
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleUninstallPlugin = async (plugin: DiscoveredPluginInfo) => {
    const key = `uninstall:${plugin.id}`
    if (confirmingKey !== key) {
      setConfirmingKey(key)
      return
    }
    setConfirmingKey(null)
    if (!transport) return
    setBusyKey(key)
    setError(null)
    try {
      await transport.call('plugin.uninstall', { pluginId: plugin.id })
      await loadAll()
      flashNotice(`Removed ${plugin.displayName || plugin.name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleAddMcpServers = async (servers: ParsedMcpServerInput[]): Promise<boolean> => {
    if (!transport || servers.length === 0) return false
    setBusyKey('add-mcp')
    setMcpModalError(null)
    try {
      for (const srv of servers) {
        await transport.call('mcp.server.add', {
          name: srv.name,
          transport: srv.transport,
          url: srv.transport === 'http' ? srv.url : null,
          command: srv.transport === 'stdio' ? srv.command : null,
          args: srv.transport === 'stdio' ? srv.args : [],
          envSecretRefs: []
        })
      }
      await transport.call('mcp.sync', {}).catch(() => {})
      await loadAll()
      flashNotice(
        servers.length === 1
          ? `Added ${servers[0].name} and synced to agents`
          : `Added ${servers.length} MCP servers and synced to agents`
      )
      return true
    } catch (err) {
      setMcpModalError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusyKey(null)
    }
  }

  const handleToggleMcp = async (id: string, enabled: boolean) => {
    if (!transport) return
    setBusyKey(`mcp-toggle:${id}`)
    setError(null)
    try {
      await transport.call('mcp.server.toggle', { id, enabled })
      await loadAll()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleRemoveMcp = async (id: string, name: string) => {
    const key = `mcp-rm:${id}`
    if (confirmingKey !== key) {
      setConfirmingKey(key)
      return
    }
    setConfirmingKey(null)
    if (!transport) return
    setBusyKey(key)
    setError(null)
    try {
      await transport.call('mcp.server.remove', { id })
      await loadAll()
      flashNotice(`Removed ${name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleShareMcp = async (srv: GlobalDiscoveredMcpServer) => {
    if (!transport) return
    setBusyKey(`share-mcp:${srv.name}`)
    setError(null)
    try {
      await transport.call('mcp.server.add', {
        name: srv.name,
        transport: srv.transport,
        url: srv.transport === 'http' ? srv.url : null,
        command: srv.transport === 'stdio' ? srv.command : null,
        args: srv.transport === 'stdio' ? srv.args : [],
        envSecretRefs: []
      })
      await transport.call('mcp.sync', {}).catch(() => {})
      await loadAll()
      flashNotice(`Shared ${srv.name} across all agents`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleShareAllMcps = async () => {
    if (!transport || detectedUnmanagedMcps.length === 0) return
    setBusyKey('share-all-mcps')
    setError(null)
    try {
      for (const srv of detectedUnmanagedMcps) {
        await transport.call('mcp.server.add', {
          name: srv.name,
          transport: srv.transport,
          url: srv.transport === 'http' ? srv.url : null,
          command: srv.transport === 'stdio' ? srv.command : null,
          args: srv.transport === 'stdio' ? srv.args : [],
          envSecretRefs: []
        })
      }
      await transport.call('mcp.sync', {}).catch(() => {})
      await loadAll()
      flashNotice(`Shared ${detectedUnmanagedMcps.length} servers across all agents`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleSyncMcp = async () => {
    if (!transport) return
    setBusyKey('mcp-sync')
    setError(null)
    try {
      await transport.call('mcp.sync', {})
      flashNotice('Synced MCP configs for all agents')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            {activeView === 'plugins' ? (
              <Package className="size-5 text-harpia-rust-ink" aria-hidden="true" />
            ) : (
              <Plug className="size-5 text-harpia-rust-ink" aria-hidden="true" />
            )}
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              {activeView === 'plugins' ? 'Plugins' : 'MCP Servers'}
            </h1>
          </div>
          <p className="text-sm text-muted-foreground">
            {activeView === 'plugins'
              ? 'Plugins and skills grouped by repository across your coding agents.'
              : 'External MCP servers connected to your coding agents.'}
          </p>
          {hasLoaded ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 font-mono text-xs tabular-nums text-muted-foreground">
              {activeView === 'plugins' ? (
                <>
                  <span>{activePluginsCount} active</span>
                  <span aria-hidden="true">·</span>
                  <span>{pluralize(groups.length, 'repo', 'repos')}</span>
                  {discovered.standaloneSkills.length > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        {pluralize(
                          discovered.standaloneSkills.length,
                          'standalone skill',
                          'standalone skills'
                        )}
                      </span>
                    </>
                  ) : null}
                </>
              ) : (
                <span>{pluralize(totalMcpCount, 'server', 'servers')}</span>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 pt-1">
              <Skeleton className="h-3.5 w-20" />
              <Skeleton className="h-3.5 w-16" />
            </div>
          )}
        </div>

        <button
          type="button"
          disabled={loading}
          onClick={() => void loadAll()}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
        >
          <RefreshCw
            aria-hidden="true"
            className={cn(
              'size-3.5',
              loading && 'motion-safe:animate-spin motion-reduce:animate-none'
            )}
          />
          <span>Refresh</span>
        </button>
      </div>

      <TopProgressBar
        active={hasLoaded && loading}
        label={activeView === 'plugins' ? 'Refreshing plugins' : 'Refreshing MCP servers'}
        className="rounded-full"
      />

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      {notice ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center gap-2 rounded-lg border border-harpia-rust-ring bg-harpia-rust-soft px-3.5 py-2 text-xs text-foreground"
        >
          <Check className="size-3.5 text-harpia-rust-ink" aria-hidden="true" />
          <span>{notice}</span>
        </div>
      ) : null}

      {/* VIEW 1: UNIFIED PLUGINS & REPOS */}
      {activeView === 'plugins' ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative w-full sm:w-72">
              <Search
                className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                type="text"
                value={pluginQuery}
                onChange={(e) => setPluginQuery(e.target.value)}
                placeholder="Search plugins, repos, or skills..."
                aria-label="Search plugins, repos, or skills"
                className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-8 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-harpia-rust-ring focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
              />
              {pluginQuery ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setPluginQuery('')}
                  className="absolute right-1 top-1 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none motion-safe:transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => {
                setModalError(null)
                setAddPluginOpen(true)
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>Add plugin</span>
            </button>
          </div>

          {!hasLoaded ? (
            <SettingsPaneSkeleton variant="plugins" compact label="Loading plugins" />
          ) : filteredGroups.length === 0 ? (
            <section className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card/60 px-6 py-10 text-center">
              <Package className="size-7 text-muted-foreground" aria-hidden="true" />
              <div className="space-y-1">
                <div className="text-sm font-medium text-foreground">
                  {groups.length === 0 ? 'No plugins yet' : 'No matching plugins'}
                </div>
                <p className="text-xs text-muted-foreground">
                  {groups.length === 0
                    ? 'Add a Git repo or local folder to install plugins for your agents.'
                    : 'Try another search term.'}
                </p>
              </div>
              {groups.length === 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setModalError(null)
                    setAddPluginOpen(true)
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>Add plugin</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setPluginQuery('')}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                >
                  <span>Clear search</span>
                </button>
              )}
            </section>
          ) : (
            <div className="space-y-4">
              {filteredGroups.map((group) => {
                const rmKey = group.sourceId ? `rm-src:${group.sourceId}` : null
                const isConfirmingRepo = rmKey !== null && confirmingKey === rmKey
                return (
                  <section
                    key={group.key}
                    className="overflow-hidden rounded-xl border border-border bg-card/60"
                  >
                    {/* Repo group header */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-background/50 px-4 py-2.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <FolderGit2
                          className="size-3.5 shrink-0 text-harpia-rust-ink"
                          aria-hidden="true"
                        />
                        <span className="text-xs font-semibold text-foreground">{group.name}</span>
                        <span className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {group.badge}
                        </span>
                        {group.commitSha ? (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {group.commitSha}
                          </span>
                        ) : null}
                        <span className="hidden truncate font-mono text-[11px] text-muted-foreground md:inline">
                          {group.location}
                        </span>
                      </div>

                      {group.sourceId ? (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyKey === `sync:${group.sourceId}`}
                            onClick={() => void handleSyncSource(group.sourceId!, group.name)}
                            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                          >
                            <RefreshCw
                              aria-hidden="true"
                              className={cn(
                                'size-3.5',
                                busyKey === `sync:${group.sourceId}` &&
                                  'motion-safe:animate-spin motion-reduce:animate-none'
                              )}
                            />
                            <span>Sync</span>
                          </button>
                          <button
                            type="button"
                            disabled={busyKey === rmKey}
                            onClick={() => void handleRemoveSource(group.sourceId!, group.name)}
                            aria-label={
                              isConfirmingRepo
                                ? `Confirm removing ${group.name} repository`
                                : `Remove ${group.name} repository`
                            }
                            className={cn(
                              'inline-flex h-8 items-center justify-center rounded-md border outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50',
                              isConfirmingRepo
                                ? 'border-destructive/60 bg-destructive/15 px-2.5 text-xs font-medium text-destructive'
                                : 'w-8 border-border bg-card text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive'
                            )}
                          >
                            {isConfirmingRepo ? (
                              <span>Remove?</span>
                            ) : (
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {/* Plugins in this repo */}
                    {group.plugins.length === 0 ? (
                      <div className="px-4 py-4 text-xs text-muted-foreground">
                        No plugins found in this repository.
                      </div>
                    ) : (
                      <div className="divide-y divide-border/70">
                        {group.plugins.map((plugin) => {
                          const isExpanded = expandedPlugins.has(plugin.id)
                          const skillsPanelId = `plugin-skills-${plugin.id}`
                          const uninstallKey = `uninstall:${plugin.id}`
                          const isConfirmingUninstall = confirmingKey === uninstallKey
                          const isBusy =
                            busyKey === `install:${plugin.id}` ||
                            busyKey === `toggle:${plugin.id}` ||
                            busyKey === uninstallKey
                          return (
                            <div key={plugin.id} className="p-4">
                              <div className="flex flex-wrap items-start justify-between gap-3">
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-sm font-semibold text-foreground">
                                      {plugin.displayName || plugin.name}
                                    </span>
                                    <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                      v{plugin.version}
                                    </span>
                                    {plugin.skills.length > 0 ? (
                                      <button
                                        type="button"
                                        aria-expanded={isExpanded}
                                        aria-controls={skillsPanelId}
                                        onClick={() => toggleExpanded(plugin.id)}
                                        className="inline-flex min-h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] text-muted-foreground outline-none motion-safe:transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
                                      >
                                        <ChevronRight
                                          aria-hidden="true"
                                          className={cn(
                                            'size-3 motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                                            isExpanded && 'rotate-90'
                                          )}
                                        />
                                        <span>
                                          {pluralize(plugin.skills.length, 'skill', 'skills')}
                                        </span>
                                      </button>
                                    ) : null}
                                    {plugin.hooksCount > 0 ? (
                                      <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                        {pluralize(plugin.hooksCount, 'hook', 'hooks')}
                                      </span>
                                    ) : null}
                                  </div>
                                  {plugin.description ? (
                                    <p className="text-xs text-muted-foreground">
                                      {plugin.description}
                                    </p>
                                  ) : null}
                                </div>

                                <div className="flex shrink-0 items-center gap-2">
                                  {plugin.installed && managedPluginIds.has(plugin.id) ? (
                                    <>
                                      <button
                                        type="button"
                                        role="switch"
                                        aria-checked={plugin.enabled}
                                        aria-label={`Toggle ${plugin.displayName || plugin.name}`}
                                        disabled={isBusy}
                                        onClick={() =>
                                          void handleTogglePlugin(plugin.id, !plugin.enabled)
                                        }
                                        className={cn(
                                          "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border outline-none after:absolute after:-inset-x-1 after:-inset-y-1.5 after:content-[''] motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50",
                                          plugin.enabled
                                            ? 'border-[var(--harpia-rust)] bg-[var(--harpia-rust)]'
                                            : 'border-border bg-muted'
                                        )}
                                      >
                                        <span
                                          className={cn(
                                            'pointer-events-none block size-3.5 rounded-full bg-white shadow-sm motion-safe:transition-transform motion-safe:duration-150',
                                            plugin.enabled ? 'translate-x-[18px]' : 'translate-x-[2px]'
                                          )}
                                        />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => void handleUninstallPlugin(plugin)}
                                        aria-label={
                                          isConfirmingUninstall
                                            ? `Confirm uninstalling ${plugin.displayName || plugin.name}`
                                            : `Uninstall ${plugin.displayName || plugin.name}`
                                        }
                                        className={cn(
                                          'inline-flex h-8 items-center justify-center rounded-md border outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50',
                                          isConfirmingUninstall
                                            ? 'border-destructive/60 bg-destructive/15 px-2.5 text-xs font-medium text-destructive'
                                            : 'w-8 border-border bg-background text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive'
                                        )}
                                      >
                                        {isConfirmingUninstall ? (
                                          <span>Remove?</span>
                                        ) : (
                                          <Trash2 className="size-3.5" aria-hidden="true" />
                                        )}
                                      </button>
                                    </>
                                  ) : plugin.installed ? (
                                    <span className="inline-flex h-8 items-center gap-1 rounded-md border border-harpia-rust-ring bg-harpia-rust-soft px-2.5 text-xs font-medium text-harpia-rust-ink">
                                      <Check className="size-3.5" aria-hidden="true" />
                                      <span>Active</span>
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleInstallPlugin(group, plugin)}
                                      className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                                    >
                                      {busyKey === `install:${plugin.id}` ? (
                                        <Loader2
                                          className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                                          aria-hidden="true"
                                        />
                                      ) : null}
                                      <span>Install</span>
                                    </button>
                                  )}
                                </div>
                              </div>

                              {isExpanded && plugin.skills.length > 0 ? (
                                <div
                                  id={skillsPanelId}
                                  className="mt-3 grid gap-2 border-t border-border/60 pt-3 sm:grid-cols-2"
                                >
                                  {plugin.skills.map((skill) => (
                                    <div
                                      key={skill.name}
                                      className="rounded-lg border border-border/70 bg-background/70 px-3 py-2"
                                    >
                                      <div className="font-mono text-xs font-medium text-foreground">
                                        {skill.name}
                                      </div>
                                      {skill.description ? (
                                        <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                                          {skill.description}
                                        </div>
                                      ) : null}
                                    </div>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </section>
                )
              })}
            </div>
          )}

          {discovered.standaloneSkills.length > 0 ? (
            <section className="overflow-hidden rounded-xl border border-border bg-card/60">
              <button
                type="button"
                aria-expanded={standaloneOpen}
                aria-controls="standalone-global-skills-panel"
                onClick={() => setStandaloneOpen((prev) => !prev)}
                className="flex min-h-10 w-full items-center justify-between gap-2 rounded-xl px-4 py-3 text-left outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-harpia-rust-ring"
              >
                <div className="flex items-center gap-2">
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      'size-3.5 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                      standaloneOpen && 'rotate-90'
                    )}
                  />
                  <span className="text-xs font-semibold text-foreground">
                    Standalone global skills
                  </span>
                  <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                    {discovered.standaloneSkills.length}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">
                  ~/.agents/skills &amp; ~/.claude/skills
                </span>
              </button>

              {standaloneOpen ? (
                <div
                  id="standalone-global-skills-panel"
                  className="grid gap-2 border-t border-border/60 p-4 sm:grid-cols-2"
                >
                  {discovered.standaloneSkills.map((skill) => (
                    <div
                      key={`${skill.rootLabel}:${skill.name}`}
                      className="rounded-lg border border-border/70 bg-background/70 px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-xs font-medium text-foreground">
                          {skill.name}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {skill.rootLabel}
                        </span>
                      </div>
                      {skill.description ? (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                          {skill.description}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      ) : null}

      {/* VIEW 2: MCP SERVERS */}
      {activeView === 'mcp' ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              Shared servers sync automatically across Claude Code, Codex, Gemini, and OpenCode.
            </p>

            <div className="flex items-center gap-2">
              {mcpServers.length > 0 ? (
                <button
                  type="button"
                  disabled={busyKey === 'mcp-sync'}
                  onClick={() => void handleSyncMcp()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={cn(
                      'size-3.5',
                      busyKey === 'mcp-sync' && 'motion-safe:animate-spin motion-reduce:animate-none'
                    )}
                  />
                  <span>Sync to agents</span>
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => {
                  setMcpModalError(null)
                  setAddMcpOpen(true)
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>Add MCP Server</span>
              </button>
            </div>
          </div>

          {!hasLoaded ? (
            <SettingsPaneSkeleton variant="mcp" compact label="Loading MCP servers" />
          ) : mcpServers.length === 0 && detectedUnmanagedMcps.length === 0 ? (
            <section className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card/60 px-6 py-10 text-center">
              <Plug className="size-7 text-muted-foreground" aria-hidden="true" />
              <div className="space-y-1">
                <div className="text-sm font-medium text-foreground">No MCP servers yet</div>
                <p className="text-xs text-muted-foreground">
                  Paste an MCP JSON block or add a server manually to share it across your agents.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setMcpModalError(null)
                  setAddMcpOpen(true)
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-harpia-rust-ring"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>Add MCP Server</span>
              </button>
            </section>
          ) : null}

          {mcpServers.length > 0 ? (
            <section className="overflow-hidden rounded-xl border border-border bg-card/60">
              <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-background/50 px-4 py-2.5">
                <h2 className="text-xs font-semibold text-foreground">
                  Shared across agents ({mcpServers.length})
                </h2>
                <span className="text-[11px] text-muted-foreground">Managed by Harpia</span>
              </div>
              <div className="divide-y divide-border/70">
                {mcpServers.map((srv) => {
                  const rmKey = `mcp-rm:${srv.id}`
                  const isConfirming = confirmingKey === rmKey
                  return (
                    <div
                      key={srv.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-foreground">{srv.name}</span>
                          <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                            {srv.transport}
                          </span>
                        </div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {srv.url || [srv.command, ...(srv.args ?? [])].filter(Boolean).join(' ')}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={srv.enabled}
                          aria-label={`Toggle ${srv.name}`}
                          disabled={busyKey === `mcp-toggle:${srv.id}`}
                          onClick={() => void handleToggleMcp(srv.id, !srv.enabled)}
                          className={cn(
                            "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border outline-none after:absolute after:-inset-x-1 after:-inset-y-1.5 after:content-[''] motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50",
                            srv.enabled
                              ? 'border-[var(--harpia-rust)] bg-[var(--harpia-rust)]'
                              : 'border-border bg-muted'
                          )}
                        >
                          <span
                            className={cn(
                              'pointer-events-none block size-3.5 rounded-full bg-white shadow-sm motion-safe:transition-transform motion-safe:duration-150',
                              srv.enabled ? 'translate-x-[18px]' : 'translate-x-[2px]'
                            )}
                          />
                        </button>
                        <button
                          type="button"
                          disabled={busyKey === rmKey}
                          onClick={() => void handleRemoveMcp(srv.id, srv.name)}
                          aria-label={
                            isConfirming ? `Confirm removing ${srv.name}` : `Remove ${srv.name}`
                          }
                          className={cn(
                            'inline-flex h-8 items-center justify-center rounded-md border outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50',
                            isConfirming
                              ? 'border-destructive/60 bg-destructive/15 px-2.5 text-xs font-medium text-destructive'
                              : 'w-8 border-border bg-background text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive'
                          )}
                        >
                          {isConfirming ? (
                            <span>Remove?</span>
                          ) : (
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          ) : null}

          {detectedUnmanagedMcps.length > 0 ? (
            <section className="overflow-hidden rounded-xl border border-border bg-card/60">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-background/50 px-4 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-xs font-semibold text-foreground">
                    Found in local agent configs ({detectedUnmanagedMcps.length})
                  </h2>
                  <span className="text-[11px] text-muted-foreground">
                    Not shared across all agents yet
                  </span>
                </div>
                {detectedUnmanagedMcps.length > 1 ? (
                  <button
                    type="button"
                    disabled={busyKey === 'share-all-mcps'}
                    onClick={() => void handleShareAllMcps()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                  >
                    {busyKey === 'share-all-mcps' ? (
                      <Loader2
                        className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span>Share all ({detectedUnmanagedMcps.length})</span>
                  </button>
                ) : null}
              </div>

              <div className="divide-y divide-border/70">
                {detectedUnmanagedMcps.map((srv) => {
                  const isSharing =
                    busyKey === `share-mcp:${srv.name}` || busyKey === 'share-all-mcps'
                  return (
                    <div
                      key={srv.name}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-foreground">{srv.name}</span>
                          <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                            {srv.transport}
                          </span>
                          {srv.detectedIn.map((agent) => (
                            <span
                              key={agent}
                              className="rounded-md border border-harpia-rust-ring bg-harpia-rust-soft px-1.5 py-0.5 text-[10px] font-medium text-harpia-rust-ink"
                            >
                              {srv.detectedIn.length === 1 ? `${agent} only` : agent}
                            </span>
                          ))}
                          {srv.envKeys.length > 0 ? (
                            <span className="font-mono text-[10px] text-muted-foreground">
                              {pluralize(srv.envKeys.length, 'env var', 'env vars')}
                            </span>
                          ) : null}
                        </div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {srv.url || [srv.command, ...(srv.args ?? [])].filter(Boolean).join(' ')}
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={isSharing}
                        onClick={() => void handleShareMcp(srv)}
                        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-harpia-rust-ring disabled:opacity-50"
                      >
                        {isSharing ? (
                          <Loader2
                            className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                            aria-hidden="true"
                          />
                        ) : null}
                        <span>Share to all</span>
                      </button>
                    </div>
                  )
                })}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      <AddPluginModal
        open={addPluginOpen}
        busy={busyKey === 'add-source'}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => setAddPluginOpen(false)}
        onAddRepo={handleAddRepoFromModal}
      />

      <AddMcpServerModal
        open={addMcpOpen}
        busy={busyKey === 'add-mcp'}
        error={mcpModalError}
        onClearError={() => setMcpModalError(null)}
        onClose={() => setAddMcpOpen(false)}
        onAddServers={handleAddMcpServers}
      />
    </div>
  )
}
