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
  FolderOpen,
  Gauge,
  Pause,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { TopProgressBar } from '@/components/ui/skeleton'
import { SettingsPaneSkeleton } from './SettingsSkeletons'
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
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '-'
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
  if (ms > 500) return 'font-semibold text-destructive'
  if (ms > 100) return 'font-medium text-[var(--harpia-rust-ink)]'
  return 'text-foreground/85'
}

function levelBadgeClass(level: TelemetryLevel): string {
  switch (level) {
    case 'error':
      return 'border-destructive/40 bg-destructive/10 text-destructive'
    case 'warn':
      return 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
    case 'info':
      return 'border-border bg-muted/60 text-foreground/85'
    case 'debug':
    case 'trace':
    default:
      return 'border-border bg-background text-muted-foreground'
  }
}

function sourceBadgeClass(source: TelemetrySource): string {
  return source === 'backend'
    ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
    : 'border-border bg-muted/60 text-foreground/85'
}

export function LogsMetricsPane(): React.JSX.Element {
  const [subTab, setSubTab] = useState<SubTabId>('overview')
  const [snapshot, setSnapshot] = useState<TelemetrySnapshot | null>(null)
  const [logs, setLogs] = useState<TelemetryLogEntry[]>([])
  const [totalBuffered, setTotalBuffered] = useState<number>(0)
  const [loading, setLoading] = useState<boolean>(false)
  const [hasLoaded, setHasLoaded] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const [storageOpen, setStorageOpen] = useState<boolean>(false)
  const [showAllSlowOps, setShowAllSlowOps] = useState<boolean>(false)

  // Logs filters
  const [sourceFilter, setSourceFilter] = useState<'all' | TelemetrySource>('all')
  const [levelFilter, setLevelFilter] = useState<'all' | TelemetryLevel>('all')
  const [domainFilter, setDomainFilter] = useState<'all' | TelemetryDomain>('all')
  const [searchText, setSearchText] = useState<string>('')
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true)
  const [expandedLogIds, setExpandedLogIds] = useState<Set<number>>(() => new Set())

  // Metrics sorting
  const [metricSortKey, setMetricSortKey] = useState<MetricSortKey>('p95Ms')
  const [metricSortAsc, setMetricSortAsc] = useState<boolean>(false)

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
      setHasLoaded(true)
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

  const visibleSlowOperations = showAllSlowOps ? slowOperations : slowOperations.slice(0, 10)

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
      {/* Compact Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Activity className="size-5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              Logs &amp; Metrics
            </h1>
            <span className="rounded-md border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--harpia-rust-ink)]">
              DEV
            </span>
          </div>
          <p className="text-sm text-muted-foreground">
            Live local telemetry, slow operations, and latency percentiles.
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 font-mono text-xs tabular-nums text-muted-foreground">
            <span>uptime {formatUptime(snapshot?.uptimeMs ?? 0)}</span>
            <span aria-hidden="true">·</span>
            <span>RSS {formatBytesMb(snapshot?.processStats.rssBytes)}</span>
            <span aria-hidden="true">·</span>
            <span>{snapshot?.processStats.activePtyCount ?? 0} PTYs</span>
            <span aria-hidden="true">·</span>
            <span>{snapshot?.processStats.bufferedLogs ?? totalBuffered} buffered</span>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAutoRefresh((v) => !v)}
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none motion-safe:transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
              autoRefresh
                ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-foreground'
                : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground'
            )}
          >
            {autoRefresh ? (
              <Pause className="size-3.5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
            ) : (
              <Play className="size-3.5" aria-hidden="true" />
            )}
            <span>{autoRefresh ? 'Live (2s)' : 'Paused'}</span>
          </button>

          <button
            type="button"
            onClick={() => void refreshData()}
            disabled={loading}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground outline-none motion-safe:transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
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

          <button
            type="button"
            onClick={() => void handleClear()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground outline-none motion-safe:transition-colors duration-150 hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      {/* Section Tabs (matching CLI & MCP tab bar) */}
      <div
        role="tablist"
        aria-label="Telemetry views"
        className="flex flex-wrap items-center gap-1.5 border-b border-border pb-2"
      >
        {(
          [
            { id: 'overview', label: 'Overview', icon: Gauge },
            { id: 'logs', label: `Logs (${logs.length})`, icon: Activity },
            { id: 'metrics', label: `Metrics (${sortedMetrics.length})`, icon: Clock }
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
                'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium outline-none motion-safe:transition-colors motion-safe:duration-150 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] motion-safe:active:scale-[0.98] motion-reduce:transition-none',
                active
                  ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground'
              )}
            >
              <Icon
                aria-hidden="true"
                className={cn('size-3.5', active && 'text-[var(--harpia-rust-ink)]')}
              />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </div>

      <TopProgressBar
        active={hasLoaded && loading && !autoRefresh}
        label="Refreshing telemetry"
        className="rounded-full"
      />

      {errorMessage ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{errorMessage}</span>
        </div>
      ) : null}

      {!hasLoaded ? (
        <SettingsPaneSkeleton variant="metrics" compact label="Loading telemetry" />
      ) : null}

      {/* TAB 1: OVERVIEW */}
      {hasLoaded && subTab === 'overview' ? (
        <div className="space-y-4">
          {/* Essential Health Strip (3 actionable counters only) */}
          <div className="grid grid-cols-3 gap-3">
            <HealthStat
              label="Logs"
              value={String(snapshot?.totalLogs ?? 0)}
              subtext={`${snapshot?.processStats.trackedMetricKeys ?? 0} tracked ops`}
              icon={Activity}
            />
            <HealthStat
              label="Errors"
              value={String(snapshot?.totalErrors ?? 0)}
              subtext={(snapshot?.totalErrors ?? 0) > 0 ? 'Needs attention' : 'All clear'}
              icon={AlertCircle}
              tone={(snapshot?.totalErrors ?? 0) > 0 ? 'danger' : 'default'}
            />
            <HealthStat
              label="Warnings"
              value={String(snapshot?.totalWarnings ?? 0)}
              subtext="Slow ops & warnings"
              icon={AlertTriangle}
              tone={(snapshot?.totalWarnings ?? 0) > 0 ? 'warn' : 'default'}
            />
          </div>

          {/* Slowest Operations (page-level flow, no inner scroll box) */}
          <section className="overflow-hidden rounded-xl border border-border bg-card/60">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-foreground">Slowest Operations</h2>
                <p className="text-xs text-muted-foreground">
                  Sorted by duration. Highlighted above 100ms and 500ms.
                </p>
              </div>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {slowOperations.length} ops
              </span>
            </div>

            {slowOperations.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-muted-foreground">
                No slow operations recorded yet. Interact with the app to capture timings.
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-border/60 bg-background/50 text-[10px] uppercase tracking-wider text-muted-foreground">
                        <th className="px-4 py-2 font-medium">Source</th>
                        <th className="px-3 py-2 font-medium">Domain</th>
                        <th className="px-3 py-2 font-medium">Operation</th>
                        <th className="px-3 py-2 font-medium">Time</th>
                        <th className="px-4 py-2 text-right font-medium">Duration</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50 font-mono">
                      {visibleSlowOperations.map((entry) => (
                        <tr
                          key={`${entry.source}-${entry.id}`}
                          className="motion-safe:transition-colors hover:bg-muted/30"
                        >
                          <td className="whitespace-nowrap px-4 py-2">
                            <span
                              className={cn(
                                'inline-flex rounded-md border px-1.5 py-0.5 text-[10px] font-semibold uppercase',
                                sourceBadgeClass(entry.source)
                              )}
                            >
                              {entry.source}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2">
                            <span className="inline-flex rounded-md border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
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
                          <td className="whitespace-nowrap px-3 py-2 text-[11px] tabular-nums text-muted-foreground">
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

                {slowOperations.length > 10 ? (
                  <div className="border-t border-border/60 px-4 py-2.5">
                    <button
                      type="button"
                      onClick={() => setShowAllSlowOps((prev) => !prev)}
                      className="text-xs font-medium text-muted-foreground outline-none motion-safe:transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
                    >
                      {showAllSlowOps
                        ? 'Show top 10 only'
                        : `Show all ${slowOperations.length} slow operations`}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          {/* Local Storage Paths: collapsed by default (progressive disclosure) */}
          <section className="rounded-xl border border-border bg-card/40">
            <button
              type="button"
              aria-expanded={storageOpen}
              aria-controls="harpia-telemetry-storage-panel"
              onClick={() => setStorageOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              <span className="inline-flex items-center gap-2">
                <FolderOpen className="size-3.5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                <span>Local storage &amp; JSONL paths</span>
              </span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-4 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none',
                  storageOpen && 'rotate-90 text-foreground'
                )}
              />
            </button>

            {storageOpen ? (
              <div
                id="harpia-telemetry-storage-panel"
                className="space-y-3 border-t border-border p-4"
              >
                <p className="text-xs text-muted-foreground">
                  Logs and metrics are stored locally as newline-delimited JSON (JSONL) with
                  automatic secret redaction.
                </p>
                <div className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3 font-mono text-[11px]">
                  <PathRow
                    label="Directory"
                    value={snapshot?.storageDir || '-'}
                    copied={copiedKey === 'dir'}
                    onCopy={() => void copyText('dir', snapshot?.storageDir ?? '')}
                  />
                  <PathRow
                    label="Logs JSONL"
                    value={snapshot?.logFilePath || '-'}
                    copied={copiedKey === 'logFile'}
                    onCopy={() => void copyText('logFile', snapshot?.logFilePath ?? '')}
                  />
                  <PathRow
                    label="Metrics JSONL"
                    value={snapshot?.metricsFilePath || '-'}
                    copied={copiedKey === 'metricsFile'}
                    onCopy={() => void copyText('metricsFile', snapshot?.metricsFilePath ?? '')}
                  />
                </div>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* TAB 2: LOGS (page-level scroll only, zero inner scroll boxes) */}
      {subTab === 'logs' ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card/60 p-3">
            <div className="inline-flex items-center rounded-lg border border-border bg-background p-0.5">
              {SOURCE_FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSourceFilter(opt.value)}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-[11px] font-medium outline-none motion-safe:transition-colors focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
                    sourceFilter === opt.value
                      ? 'bg-[var(--harpia-rust-soft)] text-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <select
              aria-label="Filter by level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as 'all' | TelemetryLevel)}
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              {LEVEL_FILTER_OPTIONS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl === 'all' ? 'All levels' : lvl.toUpperCase()}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by domain"
              value={domainFilter}
              onChange={(e) => setDomainFilter(e.target.value as 'all' | TelemetryDomain)}
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              {DOMAIN_FILTER_OPTIONS.map((dom) => (
                <option key={dom} value={dom}>
                  {dom === 'all' ? 'All domains' : dom}
                </option>
              ))}
            </select>

            <div className="relative min-w-[180px] flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Search event or message..."
                aria-label="Search telemetry logs"
                className="h-7 w-full rounded-md border border-border bg-background pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
              />
              {searchText ? (
                <button
                  type="button"
                  onClick={() => setSearchText('')}
                  aria-label="Clear log search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => void copyText('logsJson', JSON.stringify(logs, null, 2))}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
            >
              {copiedKey === 'logsJson' ? (
                <>
                  <Check className="size-3.5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                  <span>Copied JSON</span>
                </>
              ) : (
                <>
                  <Copy className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span>Copy JSON</span>
                </>
              )}
            </button>
          </div>

          <div className="overflow-x-auto rounded-xl border border-border bg-card/60">
            {logs.length === 0 ? (
              <div className="px-4 py-10 text-center text-xs text-muted-foreground">
                No telemetry logs match the current filters.
              </div>
            ) : (
              <table className="w-full text-left font-mono text-[11px]">
                <thead className="border-b border-border/70 bg-background/60 text-[10px] uppercase tracking-wider text-muted-foreground">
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
                <tbody className="divide-y divide-border/50">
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
            )}
          </div>
        </div>
      ) : null}

      {/* TAB 3: METRICS & LATENCY (page-level scroll only) */}
      {subTab === 'metrics' ? (
        <section className="overflow-hidden rounded-xl border border-border bg-card/60">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Operation Latency</h2>
              <p className="text-xs text-muted-foreground">
                Click column headers to sort by Calls, Errors, P95, or Max.
              </p>
            </div>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {sortedMetrics.length} tracked ops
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
                  <tr className="border-b border-border/60 bg-background/50 text-[10px] uppercase tracking-wider text-muted-foreground">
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
                    <th className="w-36 px-4 py-2 font-medium">Latency</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50 font-mono text-[11px]">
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

function HealthStat({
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
    <div className="rounded-xl border border-border bg-card/60 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          {label}
        </span>
        <Icon
          aria-hidden="true"
          className={cn(
            'size-3.5 shrink-0',
            tone === 'danger'
              ? 'text-destructive'
              : tone === 'warn'
                ? 'text-[var(--harpia-rust-ink)]'
                : 'text-muted-foreground'
          )}
        />
      </div>
      <div
        className={cn(
          'mt-1.5 font-mono text-xl font-semibold tabular-nums',
          tone === 'danger'
            ? 'text-destructive'
            : tone === 'warn'
              ? 'text-[var(--harpia-rust-ink)]'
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
      {value && value !== '-' ? (
        <button
          type="button"
          onClick={onCopy}
          aria-label={`Copy ${label}`}
          className="shrink-0 rounded-md p-1 text-muted-foreground outline-none motion-safe:transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
        >
          {copied ? (
            <Check className="size-3 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
          ) : (
            <Copy className="size-3" aria-hidden="true" />
          )}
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
          'motion-safe:transition-colors hover:bg-muted/30',
          hasAttrs && 'cursor-pointer',
          entry.level === 'error' && 'bg-destructive/[0.06]'
        )}
      >
        <td className="px-2 py-1.5 text-muted-foreground">
          {hasAttrs ? (
            isExpanded ? (
              <ChevronDown className="size-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3" aria-hidden="true" />
            )
          ) : null}
        </td>
        <td className="whitespace-nowrap px-2 py-1.5 tabular-nums text-muted-foreground">
          {formatTimestamp(entry.timestampMs)}
        </td>
        <td className="whitespace-nowrap px-2 py-1.5">
          <span
            className={cn(
              'inline-flex rounded-md border px-1.5 py-0.5 text-[9px] font-semibold uppercase',
              sourceBadgeClass(entry.source)
            )}
          >
            {entry.source === 'backend' ? 'BACK' : 'FRONT'}
          </span>
        </td>
        <td className="whitespace-nowrap px-2 py-1.5">
          <span
            className={cn(
              'inline-flex rounded-md border px-1.5 py-0.5 text-[9px] font-semibold uppercase',
              levelBadgeClass(entry.level)
            )}
          >
            {entry.level}
          </span>
        </td>
        <td className="whitespace-nowrap px-2 py-1.5">
          <span className="inline-flex rounded-md border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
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
            <pre className="overflow-x-auto rounded-lg border border-border/70 bg-background p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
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
          'inline-flex items-center gap-1 uppercase outline-none motion-safe:transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]',
          active ? 'text-[var(--harpia-rust-ink)]' : 'text-muted-foreground'
        )}
      >
        <span>{label}</span>
        <ArrowDownUp className="size-3" aria-hidden="true" />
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
  const barTone = metric.p95Ms > 500 ? 'bg-destructive' : 'bg-[var(--harpia-rust)]'

  return (
    <tr className="motion-safe:transition-colors hover:bg-muted/30">
      <td className="max-w-[260px] px-4 py-2">
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              'inline-flex shrink-0 rounded-md border px-1.5 py-0.5 text-[9px] font-semibold uppercase',
              sourceBadgeClass(metric.source)
            )}
          >
            {metric.source === 'backend' ? 'B' : 'F'}
          </span>
          <span className="shrink-0 rounded-md border border-border bg-background px-1.5 py-0.5 text-[9px] text-muted-foreground">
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
          metric.errorCount > 0 ? 'font-semibold text-destructive' : 'text-muted-foreground'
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
