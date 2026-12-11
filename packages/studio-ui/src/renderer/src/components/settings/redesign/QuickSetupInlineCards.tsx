import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type {
  GlobalDiscoveredMcpServer,
  GlobalDiscoverySnapshot,
  McpServerRecord,
  PluginRecord,
  PluginSourceRecord
} from '@harpia/protocol'
import {
  ArrowUpRight,
  Blocks,
  Check,
  ChevronRight,
  Cloud,
  FolderGit2,
  ListTodo,
  Loader2,
  Monitor,
  Plug,
  Plus,
  Puzzle,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Smartphone,
  Terminal,
  Ticket,
  Workflow
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { Skeleton } from '@/components/ui/skeleton'
import { useHarpiaTransport } from '../../../../../bridge/transport-context'
import type { SettingsHubId } from './settings-hubs'

const QUICK_CAPABILITIES = [
  { skillName: 'orchestration', label: 'Orchestration', icon: Workflow },
  { skillName: 'orca-cli', label: 'CLI & Browser', icon: Terminal },
  { skillName: 'orca-cli-vault', label: 'CLI Vault', icon: ShieldCheck },
  { skillName: 'orca-computer-use', label: 'Computer Use', icon: Monitor },
  { skillName: 'orca-emulator-android', label: 'Android Emulator', icon: Smartphone },
  { skillName: 'orca-linear', label: 'Linear', icon: ListTodo },
  { skillName: 'orca-emulator', label: 'iOS Simulator', icon: Smartphone },
  { skillName: 'orca-jira', label: 'Jira', icon: Ticket },
  { skillName: 'orca-per-workspace-env', label: 'Ephemeral VMs', icon: Cloud },
  { skillName: 'orca-plugin-authoring', label: 'Plugin Authoring', icon: Puzzle }
] as const

const quickCapabilitiesCache = new WeakMap<object, { installed: Set<string>; planDigest: string }>()

export function QuickCapabilitiesCard(): React.JSX.Element {
  const transport = useHarpiaTransport()
  const cachedCapabilities = transport ? (quickCapabilitiesCache.get(transport) ?? null) : null
  const [installed, setInstalled] = useState<Set<string>>(
    () => (cachedCapabilities ? new Set(cachedCapabilities.installed) : new Set())
  )
  const [planDigest, setPlanDigest] = useState(() => cachedCapabilities?.planDigest ?? '')
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [hasLoaded, setHasLoaded] = useState(() => cachedCapabilities !== null)
  const [error, setError] = useState<string | null>(null)

  const check = useCallback(async (): Promise<Set<string> | null> => {
    try {
      const plan = await window.api.skills.bundledPlan({
        names: QUICK_CAPABILITIES.map((c) => c.skillName)
      })
      const planObj = plan as
        | {
            ok?: boolean
            error?: string | { message?: string }
            planDigest?: string
            skills?: Array<{ name?: string; ops?: Array<{ kind?: string }> }>
          }
        | null
        | undefined
      if (!planObj || planObj.ok === false || !Array.isArray(planObj.skills)) {
        const msg =
          typeof planObj?.error === 'string'
            ? planObj.error
            : typeof planObj?.error?.message === 'string'
              ? planObj.error.message
              : 'Failed to inspect built-in skills.'
        setError(msg)
        return null
      }
      const next = new Set<string>()
      for (const entry of planObj.skills) {
        if (
          typeof entry.name === 'string' &&
          Array.isArray(entry.ops) &&
          entry.ops.length > 0 &&
          entry.ops.every((op) => op.kind === 'keep')
        ) {
          next.add(entry.name)
        }
      }
      const nextDigest = planObj.planDigest ?? ''
      if (transport) {
        quickCapabilitiesCache.set(transport, { installed: new Set(next), planDigest: nextDigest })
      }
      setPlanDigest(nextDigest)
      setInstalled(next)
      setError(null)
      return next
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      setHasLoaded(true)
    }
  }, [transport])

  useEffect(() => {
    void check()
  }, [check])

  const enableSkills = useCallback(
    async (names: string[], key: string) => {
      setBusyKey(key)
      setError(null)
      try {
        const fresh = await window.api.skills.bundledPlan({ names })
        const execResult = (await window.api.skills.bundledExecute({
          planDigest: fresh?.planDigest || planDigest,
          request: { names }
        })) as
          | {
              ok?: boolean
              error?: string | { message?: string }
              skills?: Array<{
                name?: string
                status?: string
                error?: string
                ops?: Array<{ status?: string; error?: string }>
              }>
            }
          | null
          | undefined

        const failures: string[] = []
        if (execResult?.ok === false) {
          const topErr =
            typeof execResult.error === 'string'
              ? execResult.error
              : typeof execResult.error?.message === 'string'
                ? execResult.error.message
                : 'Skill installation failed.'
          failures.push(topErr)
        }
        for (const entry of execResult?.skills ?? []) {
          const skillName = entry.name ?? 'skill'
          if (entry.status === 'error' || entry.status === 'failed' || entry.error) {
            failures.push(`${skillName}: ${entry.error ?? entry.status ?? 'failed'}`)
            continue
          }
          for (const op of entry.ops ?? []) {
            if (op.status === 'error' || op.status === 'failed' || op.error) {
              failures.push(`${skillName}: ${op.error ?? op.status ?? 'failed'}`)
            }
          }
        }

        const verified = await check()
        if (failures.length > 0) {
          setError(failures.join('; '))
        } else if (verified) {
          const stillMissing = names.filter((n) => !verified.has(n))
          if (stillMissing.length > 0) {
            setError(`Failed to enable built-in skill(s): ${stillMissing.join(', ')}`)
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusyKey(null)
      }
    },
    [check, planDigest]
  )

  const missing = QUICK_CAPABILITIES.map((c) => c.skillName).filter((n) => !installed.has(n))
  const visibleCapabilities = showAll ? QUICK_CAPABILITIES : QUICK_CAPABILITIES.slice(0, 6)

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Blocks className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">Built-in Agent Skills</h2>
          {hasLoaded ? (
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {installed.size}/{QUICK_CAPABILITIES.length}
            </span>
          ) : (
            <Skeleton className="h-3.5 w-8" />
          )}
        </div>

        <div className="flex items-center gap-2">
          {hasLoaded && missing.length > 0 ? (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void enableSkills(missing, '__all__')}
              className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-2.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
            >
              {busyKey === '__all__' ? (
                <Loader2
                  className="size-3 motion-safe:animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : null}
              <span>Enable all ({missing.length})</span>
            </button>
          ) : null}

          <button
            type="button"
            aria-expanded={showAll}
            onClick={() => setShowAll((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--harpia-rust-ink)] outline-none motion-safe:transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                'size-3 motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                showAll && 'rotate-90'
              )}
            />
            <span>{showAll ? 'Show less' : `Show all (${QUICK_CAPABILITIES.length})`}</span>
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-3">
        {!hasLoaded
          ? Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/70 px-3 py-2.5"
              >
                <Skeleton className="h-3.5 w-24" />
                <Skeleton className="h-6 w-14 rounded-md" />
              </div>
            ))
          : visibleCapabilities.map((cap) => {
          const Icon = cap.icon
          const ready = installed.has(cap.skillName)
          const busy = busyKey === cap.skillName || busyKey === '__all__'
          return (
            <div
              key={cap.skillName}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/70 px-3 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Icon className="size-3.5 shrink-0 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                <span className="truncate text-xs font-medium text-foreground">{cap.label}</span>
              </div>

              {ready ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--harpia-rust-ink)]">
                  <Check className="size-3" aria-hidden="true" />
                  <span>Ready</span>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void enableSkills([cap.skillName], cap.skillName)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--harpia-rust-fill)] px-2.5 py-1 text-[11px] font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
                >
                  {busy ? (
                    <Loader2
                      className="size-3 motion-safe:animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : null}
                  <span>Enable</span>
                </button>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

type QuickMcpPluginsCardProps = {
  onOpenHub: (hubId: SettingsHubId) => void
}

const quickMcpPluginsCache = new WeakMap<
  object,
  {
    servers: McpServerRecord[]
    detectedMcps: GlobalDiscoveredMcpServer[]
    pluginsCount: number
    sourcesCount: number
  }
>()

export function QuickMcpPluginsCard({
  onOpenHub
}: QuickMcpPluginsCardProps): React.JSX.Element {
  const transport = useHarpiaTransport()
  const cached = transport ? (quickMcpPluginsCache.get(transport) ?? null) : null
  const [servers, setServers] = useState<McpServerRecord[]>(() => cached?.servers ?? [])
  const [detectedMcps, setDetectedMcps] = useState<GlobalDiscoveredMcpServer[]>(
    () => cached?.detectedMcps ?? []
  )
  const [pluginsCount, setPluginsCount] = useState(() => cached?.pluginsCount ?? 0)
  const [sourcesCount, setSourcesCount] = useState(() => cached?.sourcesCount ?? 0)
  const [addMode, setAddMode] = useState<'closed' | 'mcp' | 'repo'>('closed')
  const [mcpName, setMcpName] = useState('')
  const [mcpCommandOrUrl, setMcpCommandOrUrl] = useState('')
  const [repoLocation, setRepoLocation] = useState('')
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [hasLoaded, setHasLoaded] = useState(() => cached !== null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const flash = useCallback((msg: string) => {
    setNotice(msg)
    window.setTimeout(() => setNotice((curr) => (curr === msg ? null : curr)), 2200)
  }, [])

  const load = useCallback(async () => {
    if (!transport) return
    try {
      const [mcpRes, pluginRes, srcRes, discRes] = await Promise.all([
        transport.call<McpServerRecord[]>('mcp.server.list', {}).catch(() => []),
        transport.call<PluginRecord[]>('plugin.list', {}).catch(() => []),
        transport.call<PluginSourceRecord[]>('plugin.source.list', {}).catch(() => []),
        transport
          .call<GlobalDiscoverySnapshot>('extensions.discoverGlobal', {})
          .catch(() => ({ sources: [], standaloneSkills: [], mcpServers: [] }))
      ])
      const managedMcps = Array.isArray(mcpRes) ? mcpRes : []
      const managedNames = new Set(managedMcps.map((m) => m.name.toLowerCase()))
      const extraMcps = (discRes?.mcpServers ?? []).filter(
        (m) => !managedNames.has(m.name.toLowerCase())
      )
      const managedSrcs = Array.isArray(srcRes) ? srcRes : []
      const extraSrcs = (discRes?.sources ?? []).filter((s) => !s.managedByHarpia)
      const extraPlugins = extraSrcs.reduce(
        (acc, s) => acc + s.plugins.filter((p) => p.installed).length,
        0
      )
      const nextPluginsCount = (Array.isArray(pluginRes) ? pluginRes.length : 0) + extraPlugins
      const nextSourcesCount = managedSrcs.length + extraSrcs.length
      quickMcpPluginsCache.set(transport, {
        servers: managedMcps,
        detectedMcps: extraMcps,
        pluginsCount: nextPluginsCount,
        sourcesCount: nextSourcesCount
      })
      setServers(managedMcps)
      setDetectedMcps(extraMcps)
      setPluginsCount(nextPluginsCount)
      setSourcesCount(nextSourcesCount)
    } catch {
      // Non-fatal in quick setup.
    } finally {
      setHasLoaded(true)
    }
  }, [transport])

  useEffect(() => {
    void load()
  }, [load])

  const handleToggleServer = async (srv: McpServerRecord) => {
    if (!transport) return
    setBusyKey(`mcp:${srv.id}`)
    setError(null)
    try {
      await transport.call('mcp.server.toggle', { id: srv.id, enabled: !srv.enabled })
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleSyncMcp = async () => {
    if (!transport) return
    setBusyKey('sync')
    setError(null)
    try {
      await transport.call('mcp.sync', {})
      flash('Synced to agents')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleImportDetectedMcp = async (srv: GlobalDiscoveredMcpServer) => {
    if (!transport) return
    setBusyKey(`import:${srv.name}`)
    setError(null)
    try {
      await transport.call('mcp.server.add', {
        name: srv.name,
        transport: srv.transport,
        command: srv.transport === 'stdio' ? srv.command : null,
        args: srv.transport === 'stdio' ? srv.args : [],
        url: srv.transport === 'http' ? srv.url : null,
        envSecretRefs: {}
      })
      await load()
      flash(`Imported ${srv.name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleQuickAddMcp = async (e: FormEvent) => {
    e.preventDefault()
    if (!transport || !mcpName.trim() || !mcpCommandOrUrl.trim()) return
    setBusyKey('add-mcp')
    setError(null)
    const raw = mcpCommandOrUrl.trim()
    const isHttp = /^https?:\/\//i.test(raw)
    const parts = raw.split(/\s+/).filter(Boolean)
    try {
      await transport.call('mcp.server.add', {
        name: mcpName.trim(),
        transport: isHttp ? 'http' : 'stdio',
        command: isHttp ? null : (parts[0] ?? null),
        args: isHttp ? [] : parts.slice(1),
        url: isHttp ? raw : null,
        envSecretRefs: {},
        enabled: true
      })
      setMcpName('')
      setMcpCommandOrUrl('')
      setAddMode('closed')
      await load()
      flash('MCP server added')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  const handleQuickAddRepo = async (e: FormEvent) => {
    e.preventDefault()
    if (!transport || !repoLocation.trim()) return
    setBusyKey('add-repo')
    setError(null)
    try {
      const added = await transport.call<PluginSourceRecord>('plugin.source.add', {
        location: repoLocation.trim(),
        name: null
      })
      setRepoLocation('')
      setAddMode('closed')
      await load()
      flash(`Added ${added.name} (${added.plugins.length} plugins)`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Plug className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">MCP &amp; Plugins</h2>
          <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
            {servers.length + detectedMcps.length} MCP
          </span>
          <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
            {pluginsCount} plugins
          </span>
          {sourcesCount > 0 ? (
            <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
              {sourcesCount} repos
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAddMode((curr) => (curr === 'mcp' ? 'closed' : 'mcp'))}
            className={cn(
              'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
              addMode === 'mcp'
                ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
                : 'border-border bg-background text-foreground hover:bg-muted'
            )}
          >
            <Plus className="size-3" aria-hidden="true" />
            <span>MCP</span>
          </button>

          <button
            type="button"
            onClick={() => setAddMode((curr) => (curr === 'repo' ? 'closed' : 'repo'))}
            className={cn(
              'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
              addMode === 'repo'
                ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
                : 'border-border bg-background text-foreground hover:bg-muted'
            )}
          >
            <FolderGit2 className="size-3" aria-hidden="true" />
            <span>Plugin repo</span>
          </button>

          {servers.length > 0 ? (
            <button
              type="button"
              disabled={busyKey === 'sync'}
              onClick={() => void handleSyncMcp()}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
            >
              <RefreshCw
                aria-hidden="true"
                className={cn(
                  'size-3',
                  busyKey === 'sync' && 'motion-safe:animate-spin motion-reduce:animate-none'
                )}
              />
              <span>Sync</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => onOpenHub('mcp-plugins')}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--harpia-rust-ink)] outline-none motion-safe:transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          >
            <span>Manage</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {notice ? <p className="text-xs text-[var(--harpia-rust-ink)]">{notice}</p> : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {/* Progressive disclosure: quick add MCP server */}
      {addMode === 'mcp' ? (
        <form
          onSubmit={(e) => void handleQuickAddMcp(e)}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/70 p-2.5"
        >
          <input
            type="text"
            value={mcpName}
            onChange={(e) => setMcpName(e.target.value)}
            placeholder="Name (e.g. github)"
            aria-label="MCP server name"
            className="h-8 w-36 rounded-md border border-border bg-card px-2.5 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          />
          <input
            type="text"
            value={mcpCommandOrUrl}
            onChange={(e) => setMcpCommandOrUrl(e.target.value)}
            placeholder="Command (npx -y ...) or https://..."
            aria-label="MCP server command or URL"
            className="h-8 min-w-[200px] flex-1 rounded-md border border-border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          />
          <button
            type="submit"
            disabled={busyKey !== null || !mcpName.trim() || !mcpCommandOrUrl.trim()}
            className="inline-flex h-8 items-center gap-1 rounded-md bg-[var(--harpia-rust-fill)] px-3 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
          >
            <span>Add</span>
          </button>
        </form>
      ) : null}

      {/* Progressive disclosure: quick add plugin repo */}
      {addMode === 'repo' ? (
        <form
          onSubmit={(e) => void handleQuickAddRepo(e)}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/70 p-2.5"
        >
          <input
            type="text"
            value={repoLocation}
            onChange={(e) => setRepoLocation(e.target.value)}
            placeholder="Git URL or local path (e.g. ~/repos/pster-plugins)"
            aria-label="Plugin repository URL or local path"
            className="h-8 min-w-[220px] flex-1 rounded-md border border-border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          />
          <button
            type="submit"
            disabled={busyKey !== null || !repoLocation.trim()}
            className="inline-flex h-8 items-center gap-1 rounded-md bg-[var(--harpia-rust-fill)] px-3 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
          >
            <span>Add repo</span>
          </button>
        </form>
      ) : null}

      {/* Compact live list of managed + auto-detected MCP servers */}
      {!hasLoaded ? (
        <div
          role="status"
          aria-label="Loading MCP servers"
          className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background/60"
        >
          {Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-4 w-16 rounded-md" />
              </div>
              <Skeleton className="h-6 w-14 rounded-md" />
            </div>
          ))}
        </div>
      ) : servers.length > 0 || detectedMcps.length > 0 ? (
        <div className="divide-y divide-border/60 rounded-lg border border-border bg-background/60">
          {servers.map((srv) => (
            <div key={srv.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-xs font-medium text-foreground">{srv.name}</span>
                <span className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {srv.transport}
                </span>
                <span className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline">
                  {srv.transport === 'http'
                    ? srv.url
                    : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(' ')}
                </span>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={srv.enabled}
                aria-label={`Toggle ${srv.name}`}
                disabled={busyKey === `mcp:${srv.id}`}
                onClick={() => void handleToggleServer(srv)}
                className={cn(
                  'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] motion-reduce:transition-none disabled:opacity-50',
                  srv.enabled
                    ? 'border-[var(--harpia-rust)] bg-[var(--harpia-rust)]'
                    : 'border-border bg-muted'
                )}
              >
                <span
                  className={cn(
                    'pointer-events-none block size-3.5 rounded-full bg-white shadow-sm motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                    srv.enabled ? 'translate-x-[18px]' : 'translate-x-[2px]'
                  )}
                />
              </button>
            </div>
          ))}
          {detectedMcps.map((srv) => (
            <div key={`det:${srv.name}`} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="truncate text-xs font-medium text-foreground">{srv.name}</span>
                {srv.detectedIn.map((agent) => (
                  <span
                    key={agent}
                    className="rounded-md border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--harpia-rust-ink)]"
                  >
                    {agent}
                  </span>
                ))}
              </div>

              <button
                type="button"
                disabled={busyKey === `import:${srv.name}`}
                onClick={() => void handleImportDetectedMcp(srv)}
                className="inline-flex h-6 shrink-0 items-center rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
              >
                <span>Import</span>
              </button>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          No external MCP servers detected yet. Add one above or connect a plugin repo.
        </p>
      )}
    </section>
  )
}

type QuickGlobalRulesCardProps = {
  onOpenHubDetail: (hubId: SettingsHubId, sectionId: string) => void
}

const quickGlobalRulesCache = new WeakMap<
  object,
  { savedContent: string; rulesSource: string | null }
>()

export function QuickGlobalRulesCard({
  onOpenHubDetail
}: QuickGlobalRulesCardProps): React.JSX.Element {
  const transport = useHarpiaTransport()
  const cached = transport ? (quickGlobalRulesCache.get(transport) ?? null) : null
  const [savedContent, setSavedContent] = useState(() => cached?.savedContent ?? '')
  const [rulesSource, setRulesSource] = useState<string | null>(() => cached?.rulesSource ?? null)
  const [draft, setDraft] = useState(() => cached?.savedContent ?? '')
  const [hasLoaded, setHasLoaded] = useState(() => cached !== null)
  const [saving, setSaving] = useState(false)
  const [savedFlag, setSavedFlag] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!transport) return
    let cancelled = false
    const prevSaved = quickGlobalRulesCache.get(transport)?.savedContent ?? ''
    transport
      .call<{ exists?: boolean; content?: string; source?: string }>('rules.read', {})
      .then((res) => {
        if (cancelled) return
        const text = typeof res?.content === 'string' ? res.content : ''
        const source = typeof res?.source === 'string' && res.source !== 'harpia' ? res.source : null
        quickGlobalRulesCache.set(transport, { savedContent: text, rulesSource: source })
        setSavedContent(text)
        setDraft((curr) => (curr === prevSaved ? text : curr))
        setRulesSource(source)
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setHasLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [transport])

  const dirty = draft !== savedContent

  const handleSave = async () => {
    if (!transport) return
    setSaving(true)
    setError(null)
    try {
      await transport.call('rules.sync', {
        content: draft,
        targets: null,
        conflictPolicy: 'backup-and-replace'
      })
      quickGlobalRulesCache.set(transport, { savedContent: draft, rulesSource })
      setSavedContent(draft)
      setSavedFlag(true)
      window.setTimeout(() => setSavedFlag(false), 1800)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ScrollText className="size-4 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">Global Rules</h2>
          {rulesSource ? (
            <span className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {rulesSource}
            </span>
          ) : null}
          {dirty ? (
            <span className="rounded-md border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--harpia-rust-ink)]">
              Unsaved
            </span>
          ) : savedFlag ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--harpia-rust-ink)]">
              <Check className="size-3" aria-hidden="true" />
              <span>Synced</span>
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving || !dirty}
            onClick={() => void handleSave()}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-2.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-40"
          >
            {saving ? (
              <Loader2
                className="size-3 motion-safe:animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : null}
            <span>Save &amp; sync</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenHubDetail('global-rules', 'global-rules')}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--harpia-rust-ink)] outline-none motion-safe:transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          >
            <span>Full editor</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {!hasLoaded ? (
        <div
          role="status"
          aria-label="Loading global rules"
          className="h-[96px] space-y-2 rounded-lg border border-border bg-background/70 px-3 py-2.5"
        >
          <Skeleton className="h-3 w-3/4" />
          <Skeleton className="h-3 w-1/2" />
          <Skeleton className="h-3 w-5/6" />
          <Skeleton className="h-3 w-2/5" />
        </div>
      ) : (
        <textarea
          rows={4}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Standing rules synced to every coding agent (e.g. never run git push without asking, always run tests before finishing)..."
          aria-label="Global rules applied to all agents"
          className="w-full resize-y rounded-lg border border-border bg-background/70 px-3 py-2 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
        />
      )}
    </section>
  )
}
