import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowDownUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Database,
  FolderOpen,
  Gauge,
  Pause,
  Play,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  X
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import {
  harpiaTelemetry,
  type TelemetryDomain,
  type TelemetryLevel,
  type TelemetryLogEntry,
  type TelemetryMetricSummary,
  type TelemetrySnapshot,
  type TelemetrySource
} from '../../../../../bridge/harpia-telemetry'

type SubTabId = 'overview' | 'logs' | 'metrics'
type MetricSortKey = 'p95Ms' | 'maxMs' | 'count' | 'errorCount'

const DOMAIN_FILTER_OPTIONS: readonly ('all' | TelemetryDomain)[] = [
  'all',
  'ipc',
  'rpc',
  'git',
  'db',
  'pty',
  'ui',
  'lazy',
  'perf',
  'error',
  'runtime'
]

const LEVEL_FILTER_OPTIONS: readonly ('all' | TelemetryLevel)[] = [
  'all',
  'error',
  'warn',
  'info',
  'debug'
]

const SOURCE_FILTER_OPTIONS: readonly { value: 'all' | TelemetrySource; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'backend', label: 'Backend' },
  { value: 'frontend', label: 'Frontend' }
]

function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  if (ms >= 10) return `${Math.round(ms)}ms`
  return `${ms.toFixed(1)}ms`
}

function formatUptime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  const totalSec = Math.floor(ms / 1000)
  const hrs = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hrs > 0) return `${hrs}h ${mins}m`
  if (mins > 0) return `${mins}m ${secs}s`
  return `${secs}s`
}

function formatBytesMb(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'N/A'
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatTimestamp(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const frac = String(d.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${frac}`
}

function durationColorClass(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return 'text-muted-foreground'
  if (ms > 500) return 'text-red-400 font-semibold'
  if (ms > 100) return 'text-amber-400 font-medium'
  return 'text-foreground/85'
}

function levelBadgeClass(level: TelemetryLevel): string {
  switch (level) {
    case 'error':
      return 'border-red-500/35 bg-red-500/15 text-red-300'
    case 'warn':
      return 'border-amber-500/35 bg-amber-500/15 text-amber-300'
    case 'info':
      return 'border-sky-500/30 bg-sky-500/10 text-sky-300'
    case 'debug':
    case 'trace':
    default:
      return 'border-border bg-muted/60 text-muted-foreground'
  }
}

function sourceBadgeClass(source: TelemetrySource): string {
  return source === 'backend'
    ? 'border-[#D9531E]/40 bg-[#D9531E]/15 text-[#F07B4A]'
    : 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
}

export function LogsMetricsPane(): React.JSX.Element {
  const [subTab, setSubTab] = useState<SubTabId>('overview')
  const [snapshot, setSnapshot] = useState<TelemetrySnapshot | null>(null)
  const [logs, setLogs] = useState<TelemetryLogEntry[]>([])
  const [totalBuffered, setTotalBuffered] = useState<number>(0)
  const [loading, setLoading] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  // Logs Explorer filters
  const [sourceFilter, setSourceFilter] = useState<'all' | TelemetrySource>('all')
  const [levelFilter, setLevelFilter] = useState<'all' | TelemetryLevel>('all')
  const [domainFilter, setDomainFilter] = useState<'all' | TelemetryDomain>('all')
  const [searchText, setSearchText] = useState<string>('')
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true)
  const [expandedLogIds, setExpandedLogIds] = useState<Set<number>>(() => new Set())

  // Metrics sorting
  const [metricSortKey, setMetricSortKey] = useState<MetricSortKey>('p95Ms')
  const [metricSortAsc, setMetricSortAsc] = useState<boolean>(false)

  // Copy feedback
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const flashCopied = useCallback((key: string) => {
    setCopiedKey(key)
    window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr))
    }, 1600)
  }, [])

  const copyText = useCallback(
    async (key: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text)
        flashCopied(key)
      } catch {
        // Clipboard permission denied in non-secure context
      }
    },
    [flashCopied]
  )

  const refreshData = useCallback(async () => {
    setLoading(true)
    setErrorMessage(null)
    try {
      const [snap, queryRes] = await Promise.all([
        harpiaTelemetry.snapshot(),
        harpiaTelemetry.query({
          source: sourceFilter === 'all' ? undefined : sourceFilter,
          level: levelFilter === 'all' ? undefined : levelFilter,
          domain: domainFilter === 'all' ? undefined : domainFilter,
          search: searchText.trim() || undefined,
          limit: 250
        })
      ])
      setSnapshot(snap)
      setLogs(queryRes.entries)
      setTotalBuffered(queryRes.totalBuffered)
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [domainFilter, levelFilter, searchText, sourceFilter])

  useEffect(() => {
    void refreshData()
  }, [refreshData])

  useEffect(() => {
    if (!autoRefresh) return
    const id = window.setInterval(() => {
      void refreshData()
    }, 2000)
    return () => window.clearInterval(id)
  }, [autoRefresh, refreshData])

  const handleClear = useCallback(async () => {
    try {
      await harpiaTelemetry.clear()
      setExpandedLogIds(new Set())
      await refreshData()
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err))
    }
  }, [refreshData])

  const toggleExpandLog = useCallback((id: number) => {
    setExpandedLogIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }, [])

  const handleSortMetric = useCallback(
    (key: MetricSortKey) => {
      if (metricSortKey === key) {
        setMetricSortAsc((prev) => !prev)
      } else {
        setMetricSortKey(key)
        setMetricSortAsc(false)
      }
    },
    [metricSortKey]
  )

  const slowOperations = useMemo(() => {
    const items = snapshot?.slowOperations ?? []
    return [...items].sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
  }, [snapshot?.slowOperations])

  const sortedMetrics = useMemo(() => {
    const list = [...(snapshot?.metrics ?? [])]
    list.sort((a, b) => {
      const av = a[metricSortKey] ?? 0
      const bv = b[metricSortKey] ?? 0
      return metricSortAsc ? av - bv : bv - av
    })
    return list
  }, [snapshot?.metrics, metricSortKey, metricSortAsc])

  const maxObservedLatencyMs = useMemo(() => {
    let maxVal = 100
    for (const m of sortedMetrics) {
      if (m.maxMs > maxVal) maxVal = m.maxMs
      if (m.p95Ms > maxVal) maxVal = m.p95Ms
    }
    return maxVal
  }, [sortedMetrics])

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              Logs &amp; Metrics
            </h1>
            <span className="rounded border border-[#D9531E]/40 bg-[#D9531E]/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-[#F07B4A]">
              DEV
            </span>
          </div>
          <p className="text-sm text-muted-foreground">
            Live backend and frontend telemetry, slow operations, and latency percentiles for local
            profiling.
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAutoRefresh((v) => !v)}
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
              autoRefresh
                ? 'border-[#D9531E]/50 bg-[#D9531E]/15 text-foreground'
                : 'border-border bg-card/40 text-muted-foreground hover:bg-muted hover:text-foreground'
            )}
          >
            {autoRefresh ? (
              <Pause className="size-3.5 text-[#D9531E]" />
            ) : (
              <Play className="size-3.5" />
            )}
            <span>{autoRefresh ? 'Live (2s)' : 'Paused'}</span>
          </button>

          <button
            type="button"
            onClick={() => void refreshData()}
            disabled={loading}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card/40 px-2.5 text-xs font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-[#D9531E]"
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={() => void handleClear()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card/40 px-2.5 text-xs font-medium text-muted-foreground outline-none transition-colors duration-150 hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-300 focus-visible:ring-2 focus-visible:ring-[#D9531E]"
          >
            <Trash2 className="size-3.5" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      {/* Sub-tabs */}
      <div
        role="tablist"
        aria-label="Telemetry views"
        className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5"
      >
        {(
          [
            { id: 'overview', label: 'Overview & Bottlenecks', icon: Gauge },
            { id: 'logs', label: `Logs Explorer (${logs.length})`, icon: Activity },
            {
              id: 'metrics',
              label: `Metrics & Latency (${sortedMetrics.length})`,
              icon: Clock
            }
          ] as const
        ).map((tab) => {
          const Icon = tab.icon
          const active = subTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSubTab(tab.id)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[#D9531E]',
                active
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className={cn('size-3.5', active ? 'text-[#D9531E]' : 'text-muted-foreground')} />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </div>

      {errorMessage ? (
        <div className="flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
          <AlertCircle className="size-4 shrink-0 text-red-400" />
          <span className="min-w-0 flex-1 truncate">{errorMessage}</span>
        </div>
      ) : null}

      {/* SUB-TAB 1: OVERVIEW & BOTTLENECKS */}
      {subTab === 'overview' ? (
        <div className="space-y-5">
          {/* KPI Cards */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <KpiCard
              label="Total Logs"
              value={String(snapshot?.totalLogs ?? 0)}
              subtext={`${snapshot?.processStats.bufferedLogs ?? totalBuffered} buffered`}
              icon={Activity}
            />
            <KpiCard
              label="Errors"
              value={String(snapshot?.totalErrors ?? 0)}
              subtext={(snapshot?.totalErrors ?? 0) > 0 ? 'Needs attention' : 'All clear'}
              icon={AlertCircle}
              tone={(snapshot?.totalErrors ?? 0) > 0 ? 'danger' : 'default'}
            />
            <KpiCard
              label="Warnings"
              value={String(snapshot?.totalWarnings ?? 0)}
              subtext="Slow ops & warnings"
              icon={AlertTriangle}
              tone={(snapshot?.totalWarnings ?? 0) > 0 ? 'warn' : 'default'}
            />
            <KpiCard
              label="Process RSS"
              value={formatBytesMb(snapshot?.processStats.rssBytes)}
              subtext={`${snapshot?.processStats.trackedMetricKeys ?? 0} metric keys`}
              icon={Database}
            />
            <KpiCard
              label="Uptime"
              value={formatUptime(snapshot?.uptimeMs ?? 0)}
              subtext={
                snapshot?.sessionStartedAtMs
                  ? `Since ${formatTimestamp(snapshot.sessionStartedAtMs).slice(0, 8)}`
                  : 'Current session'
              }
              icon={Clock}
            />
            <KpiCard
              label="Active PTYs"
              value={String(snapshot?.processStats.activePtyCount ?? 0)}
              subtext={`${snapshot?.processStats.activeWorkspaceCount ?? 0} workspaces`}
              icon={Terminal}
            />
          </div>

          {/* Slowest Operations */}
          <section className="overflow-hidden rounded-xl border border-border bg-card/40">
            <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
              <div>
                <h2 className="text-sm font-medium text-foreground">Slowest Operations</h2>
                <p className="text-xs text-muted-foreground">
                  Sorted by duration descending.{' '}
                  <span className="text-amber-400">&gt;100ms</span> amber,{' '}
                  <span className="text-red-400">&gt;500ms</span> red.
                </p>
              </div>
              <span className="font-mono text-xs text-muted-foreground">
                {slowOperations.length} ops
              </span>
            </div>

            {slowOperations.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-muted-foreground">
                No slow operations recorded yet. Interact with the app to capture timings.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-border/60 bg-muted/20 text-[10px] uppercase tracking-wider text-muted-foreground">
                      <th className="px-4 py-2 font-medium">Source</th>
                      <th className="px-3 py-2 font-medium">Domain</th>
                      <th className="px-3 py-2 font-medium">Operation</th>
                      <th className="px-3 py-2 font-medium">Time</th>
                      <th className="px-4 py-2 text-right font-medium">Duration</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40 font-mono">
                    {slowOperations.slice(0, 20).map((entry) => (
                      <tr
                        key={`${entry.source}-${entry.id}`}
                        className="transition-colors hover:bg-muted/30"
                      >
                        <td className="whitespace-nowrap px-4 py-2">
                          <span
                            className={cn(
                              'inline-flex rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase',
                              sourceBadgeClass(entry.source)
                            )}
                          >
                            {entry.source}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          <span className="inline-flex rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {entry.domain}
                          </span>
                        </td>
                        <td className="max-w-[320px] truncate px-3 py-2 text-foreground">
                          <div>{entry.event}</div>
                          {entry.message && entry.message !== entry.event ? (
                            <div className="truncate font-sans text-[11px] text-muted-foreground">
                              {entry.message}
                            </div>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-[11px] text-muted-foreground">
                          {formatTimestamp(entry.timestampMs)}
                        </td>
                        <td
                          className={cn(
                            'whitespace-nowrap px-4 py-2 text-right tabular-nums',
                            durationColorClass(entry.durationMs)
                          )}
                        >
                          {formatDurationMs(entry.durationMs)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Storage Location Card */}
          <section className="rounded-xl border border-border bg-card/40 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <FolderOpen className="mt-0.5 size-4 shrink-0 text-[#D9531E]" />
                <div>
                  <h2 className="text-sm font-medium text-foreground">Local Storage Location</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Logs and metrics are persisted locally in newline-delimited JSON (JSONL),
                    structured for future Sentry and OpenTelemetry (OTLP) exporters.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={!snapshot?.storageDir}
                onClick={() => void copyText('storageDir', snapshot?.storageDir ?? '')}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              >
                {copiedKey === 'storageDir' ? (
                  <>
                    <Check className="size-3.5 text-emerald-400" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5 text-muted-foreground" />
                    <span>Copy Path</span>
                  </>
                )}
              </button>
            </div>

            <div className="mt-3 space-y-2 rounded-lg border border-border/60 bg-background/60 p-3 font-mono text-[11px]">
              <PathRow
                label="Directory"
                value={snapshot?.storageDir || '—'}
                copied={copiedKey === 'dir'}
                onCopy={() => void copyText('dir', snapshot?.storageDir ?? '')}
              />
              <PathRow
                label="Logs JSONL"
                value={snapshot?.logFilePath || '—'}
                copied={copiedKey === 'logFile'}
                onCopy={() => void copyText('logFile', snapshot?.logFilePath ?? '')}
              />
              <PathRow
                label="Metrics JSONL"
                value={snapshot?.metricsFilePath || '—'}
                copied={copiedKey === 'metricsFile'}
                onCopy={() => void copyText('metricsFile', snapshot?.metricsFilePath ?? '')}
              />
            </div>
          </section>
        </div>
      ) : null}

      {/* SUB-TAB 2: LOGS EXPLORER */}
      {subTab === 'logs' ? (
        <div className="space-y-3">
          {/* Filter Bar */}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card/40 p-3">
            {/* Source segmented control */}
            <div className="inline-flex items-center rounded-lg border border-border bg-background p-0.5">
              {SOURCE_FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSourceFilter(opt.value)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors',
                    sourceFilter === opt.value
                      ? 'bg-[#D9531E]/20 text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* Level select */}
            <select
              aria-label="Filter by level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as 'all' | TelemetryLevel)}
              className="h-7 rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              {LEVEL_FILTER_OPTIONS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl === 'all' ? 'All levels' : lvl.toUpperCase()}
                </option>
              ))}
            </select>

            {/* Domain select */}
            <select
              aria-label="Filter by domain"
              value={domainFilter}
              onChange={(e) => setDomainFilter(e.target.value as 'all' | TelemetryDomain)}
              className="h-7 rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              {DOMAIN_FILTER_OPTIONS.map((dom) => (
                <option key={dom} value={dom}>
                  {dom === 'all' ? 'All domains' : dom}
                </option>
              ))}
            </select>

            {/* Search */}
            <div className="relative min-w-[180px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Search event or message..."
                aria-label="Search telemetry logs"
                className="h-7 w-full rounded-lg border border-border bg-background pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-[#D9531E]"
              />
              {searchText ? (
                <button
                  type="button"
                  onClick={() => setSearchText('')}
                  aria-label="Clear log search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>

            {/* Copy JSON */}
            <button
              type="button"
              onClick={() => void copyText('logsJson', JSON.stringify(logs, null, 2))}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[#D9531E]"
            >
              {copiedKey === 'logsJson' ? (
                <>
                  <Check className="size-3.5 text-emerald-400" />
                  <span>Copied JSON</span>
                </>
              ) : (
                <>
                  <Copy className="size-3.5 text-muted-foreground" />
                  <span>Copy JSON</span>
                </>
              )}
            </button>
          </div>

          {/* Log Table */}
          <div className="overflow-hidden rounded-xl border border-border bg-card/40">
            {logs.length === 0 ? (
              <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                No telemetry logs match the current filters.
              </div>
            ) : (
              <div className="max-h-[540px] overflow-auto">
                <table className="w-full text-left font-mono text-[11px]">
                  <thead className="sticky top-0 z-10 border-b border-border/70 bg-background/95 text-[10px] uppercase tracking-wider text-muted-foreground backdrop-blur">
                    <tr>
                      <th className="w-6 px-2 py-2" />
                      <th className="whitespace-nowrap px-2 py-2 font-medium">Time</th>
                      <th className="whitespace-nowrap px-2 py-2 font-medium">Src</th>
                      <th className="whitespace-nowrap px-2 py-2 font-medium">Lvl</th>
                      <th className="whitespace-nowrap px-2 py-2 font-medium">Domain</th>
                      <th className="whitespace-nowrap px-2 py-2 font-medium">Event</th>
                      <th className="whitespace-nowrap px-2 py-2 text-right font-medium">Dur</th>
                      <th className="px-3 py-2 font-medium">Message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40">
                    {logs.map((entry) => {
                      const hasAttrs =
                        entry.attributes !== null &&
                        entry.attributes !== undefined &&
                        Object.keys(entry.attributes).length > 0
                      const isExpanded = expandedLogIds.has(entry.id)
                      return (
                        <LogRow
                          key={`${entry.source}-${entry.id}-${entry.timestampMs}`}
                          entry={entry}
                          hasAttrs={hasAttrs}
                          isExpanded={isExpanded}
                          onToggle={() => toggleExpandLog(entry.id)}
                        />
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      ) : null}

      {/* SUB-TAB 3: METRICS & LATENCY */}
      {subTab === 'metrics' ? (
        <section className="overflow-hidden rounded-xl border border-border bg-card/40">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
            <div>
              <h2 className="text-sm font-medium text-foreground">Operation Latency Breakdown</h2>
              <p className="text-xs text-muted-foreground">
                Click column headers to sort by P95, Max, Calls, or Errors. Inline bar shows P95
                (solid) vs Max (translucent).
              </p>
            </div>
            <span className="font-mono text-xs text-muted-foreground">
              {sortedMetrics.length} tracked operations
            </span>
          </div>

          {sortedMetrics.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-muted-foreground">
              No latency metrics collected yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border/60 bg-muted/20 text-[10px] uppercase tracking-wider text-muted-foreground">
                    <th className="px-4 py-2 font-medium">Operation</th>
                    <SortableHeader
                      label="Calls"
                      active={metricSortKey === 'count'}
                      asc={metricSortAsc}
                      onClick={() => handleSortMetric('count')}
                    />
                    <SortableHeader
                      label="Errors"
                      active={metricSortKey === 'errorCount'}
                      asc={metricSortAsc}
                      onClick={() => handleSortMetric('errorCount')}
                    />
                    <th className="px-2.5 py-2 text-right font-medium">Avg</th>
                    <th className="px-2.5 py-2 text-right font-medium">P50</th>
                    <SortableHeader
                      label="P95"
                      active={metricSortKey === 'p95Ms'}
                      asc={metricSortAsc}
                      onClick={() => handleSortMetric('p95Ms')}
                    />
                    <th className="px-2.5 py-2 text-right font-medium">P99</th>
                    <SortableHeader
                      label="Max"
                      active={metricSortKey === 'maxMs'}
                      asc={metricSortAsc}
                      onClick={() => handleSortMetric('maxMs')}
                    />
                    <th className="w-36 px-4 py-2 font-medium">Latency Bar</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40 font-mono text-[11px]">
                  {sortedMetrics.map((metric) => (
                    <MetricRow
                      key={`${metric.source}:${metric.domain}:${metric.name}`}
                      metric={metric}
                      scaleMaxMs={maxObservedLatencyMs}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </div>
  )
}

function KpiCard({
  label,
  value,
  subtext,
  icon: Icon,
  tone = 'default'
}: {
  label: string
  value: string
  subtext: string
  icon: React.ComponentType<{ className?: string }>
  tone?: 'default' | 'warn' | 'danger'
}): React.JSX.Element {
  return (
    <div className="rounded-xl border border-border bg-card/40 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          {label}
        </span>
        <Icon
          className={cn(
            'size-3.5 shrink-0',
            tone === 'danger'
              ? 'text-red-400'
              : tone === 'warn'
                ? 'text-amber-400'
                : 'text-[#D9531E]'
          )}
        />
      </div>
      <div
        className={cn(
          'mt-1.5 font-mono text-xl font-semibold tabular-nums',
          tone === 'danger'
            ? 'text-red-300'
            : tone === 'warn'
              ? 'text-amber-300'
              : 'text-foreground'
        )}
      >
        {value}
      </div>
      <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{subtext}</div>
    </div>
  )
}

function PathRow({
  label,
  value,
  copied,
  onCopy
}: {
  label: string
  value: string
  copied: boolean
  onCopy: () => void
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <span className="w-24 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate text-foreground/90" title={value}>
        {value}
      </span>
      {value && value !== '—' ? (
        <button
          type="button"
          onClick={onCopy}
          aria-label={`Copy ${label}`}
          className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {copied ? <Check className="size-3 text-emerald-400" /> : <Copy className="size-3" />}
        </button>
      ) : null}
    </div>
  )
}

function LogRow({
  entry,
  hasAttrs,
  isExpanded,
  onToggle
}: {
  entry: TelemetryLogEntry
  hasAttrs: boolean
  isExpanded: boolean
  onToggle: () => void
}): React.JSX.Element {
  return (
    <>
      <tr
        onClick={hasAttrs ? onToggle : undefined}
        className={cn(
          'transition-colors hover:bg-muted/30',
          hasAttrs && 'cursor-pointer',
          entry.level === 'error' && 'bg-red-500/[0.04]'
        )}
      >
        <td className="px-2 py-1.5 text-muted-foreground">
          {hasAttrs ? (
            isExpanded ? (
              <ChevronDown className="size-3" />
            ) : (
              <ChevronRight className="size-3" />
            )
          ) : null}
        </td>
        <td className="whitespace-nowrap px-2 py-1.5 text-muted-foreground tabular-nums">
          {formatTimestamp(entry.timestampMs)}
        </td>
        <td className="whitespace-nowrap px-2 py-1.5">
          <span
            className={cn(
              'inline-flex rounded border px-1 py-0.5 text-[9px] font-semibold uppercase',
              sourceBadgeClass(entry.source)
            )}
          >
            {entry.source === 'backend' ? 'BACK' : 'FRONT'}
          </span>
        </td>
        <td className="whitespace-nowrap px-2 py-1.5">
          <span
            className={cn(
              'inline-flex rounded border px-1 py-0.5 text-[9px] font-semibold uppercase',
              levelBadgeClass(entry.level)
            )}
          >
            {entry.level}
          </span>
        </td>
        <td className="whitespace-nowrap px-2 py-1.5">
          <span className="inline-flex rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {entry.domain}
          </span>
        </td>
        <td className="max-w-[180px] truncate px-2 py-1.5 text-foreground" title={entry.event}>
          {entry.event}
        </td>
        <td
          className={cn(
            'whitespace-nowrap px-2 py-1.5 text-right tabular-nums',
            durationColorClass(entry.durationMs)
          )}
        >
          {formatDurationMs(entry.durationMs)}
        </td>
        <td
          className="max-w-[300px] truncate px-3 py-1.5 font-sans text-xs text-foreground/85"
          title={entry.message}
        >
          {entry.message}
        </td>
      </tr>
      {hasAttrs && isExpanded ? (
        <tr className="bg-background/70">
          <td colSpan={8} className="px-4 py-2.5">
            <pre className="max-h-48 overflow-auto rounded-lg border border-border/60 bg-background p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
              {JSON.stringify(entry.attributes, null, 2)}
            </pre>
          </td>
        </tr>
      ) : null}
    </>
  )
}

function SortableHeader({
  label,
  active,
  asc,
  onClick
}: {
  label: string
  active: boolean
  asc: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <th className="px-2.5 py-2 text-right font-medium">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'inline-flex items-center gap-1 uppercase transition-colors hover:text-foreground',
          active ? 'text-[#D9531E]' : 'text-muted-foreground'
        )}
      >
        <span>{label}</span>
        <ArrowDownUp className="size-3" />
        {active ? <span className="sr-only">{asc ? 'ascending' : 'descending'}</span> : null}
      </button>
    </th>
  )
}

function MetricRow({
  metric,
  scaleMaxMs
}: {
  metric: TelemetryMetricSummary
  scaleMaxMs: number
}): React.JSX.Element {
  const p95Pct = Math.min(100, Math.max(2, (metric.p95Ms / scaleMaxMs) * 100))
  const maxPct = Math.min(100, Math.max(p95Pct, (metric.maxMs / scaleMaxMs) * 100))
  const barTone =
    metric.p95Ms > 500
      ? 'bg-red-500'
      : metric.p95Ms > 100
        ? 'bg-amber-500'
        : 'bg-[#D9531E]'

  return (
    <tr className="transition-colors hover:bg-muted/30">
      <td className="max-w-[260px] px-4 py-2">
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              'inline-flex shrink-0 rounded border px-1 py-0.5 text-[9px] font-semibold uppercase',
              sourceBadgeClass(metric.source)
            )}
          >
            {metric.source === 'backend' ? 'B' : 'F'}
          </span>
          <span className="shrink-0 rounded border border-border bg-muted/40 px-1 py-0.5 text-[9px] text-muted-foreground">
            {metric.domain}
          </span>
          <span className="truncate text-foreground" title={metric.name}>
            {metric.name}
          </span>
        </div>
      </td>
      <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-foreground/85">
        {metric.count}
      </td>
      <td
        className={cn(
          'whitespace-nowrap px-2.5 py-2 text-right tabular-nums',
          metric.errorCount > 0 ? 'font-semibold text-red-400' : 'text-muted-foreground'
        )}
      >
        {metric.errorCount}
      </td>
      <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-muted-foreground">
        {formatDurationMs(metric.avgMs)}
      </td>
      <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-muted-foreground">
        {formatDurationMs(metric.p50Ms)}
      </td>
      <td
        className={cn(
          'whitespace-nowrap px-2.5 py-2 text-right tabular-nums',
          durationColorClass(metric.p95Ms)
        )}
      >
        {formatDurationMs(metric.p95Ms)}
      </td>
      <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums text-muted-foreground">
        {formatDurationMs(metric.p99Ms)}
      </td>
      <td
        className={cn(
          'whitespace-nowrap px-2.5 py-2 text-right tabular-nums',
          durationColorClass(metric.maxMs)
        )}
      >
        {formatDurationMs(metric.maxMs)}
      </td>
      <td className="px-4 py-2">
        <div
          className="relative h-2 w-full overflow-hidden rounded-full bg-muted/60"
          title={`P95: ${formatDurationMs(metric.p95Ms)} / Max: ${formatDurationMs(metric.maxMs)}`}
        >
          <div
            className={cn('absolute inset-y-0 left-0 rounded-full opacity-35', barTone)}
            style={{ width: `${maxPct}%` }}
          />
          <div
            className={cn('absolute inset-y-0 left-0 rounded-full', barTone)}
            style={{ width: `${p95Pct}%` }}
          />
        </div>
      </td>
    </tr>
  )
}

export default LogsMetricsPane
