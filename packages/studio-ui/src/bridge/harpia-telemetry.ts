import type { HarpiaTransport } from '@harpia/protocol'

export type TelemetrySource = 'backend' | 'frontend'

export type TelemetryLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'

export type TelemetryDomain =
  | 'ipc'
  | 'rpc'
  | 'git'
  | 'db'
  | 'pty'
  | 'agent'
  | 'runtime'
  | 'ui'
  | 'lazy'
  | 'perf'
  | 'error'
  | 'system'

export interface TelemetryIngestItem {
  timestampMs?: number
  level: TelemetryLevel
  domain: TelemetryDomain
  event: string
  message: string
  durationMs?: number | null
  ok?: boolean | null
  status?: string | null
  attributes?: Record<string, unknown> | null
}

interface TelemetryWireIngestItem {
  timestampMs?: number | null
  level: TelemetryLevel
  source: TelemetrySource
  domain: TelemetryDomain
  event: string
  message: string
  durationMs?: number | null
  status?: string | null
  attributes?: Record<string, unknown> | null
}

export interface TelemetryLogEntry {
  id: number
  timestampMs: number
  source: TelemetrySource
  level: TelemetryLevel
  domain: TelemetryDomain
  event: string
  message: string
  durationMs?: number | null
  ok?: boolean | null
  attributes?: Record<string, unknown> | null
}

export interface TelemetryMetricSummary {
  source: TelemetrySource
  domain: TelemetryDomain
  name: string
  count: number
  errorCount: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  lastMs: number
  lastUpdatedAtMs?: number
}

export interface TelemetryProcessStats {
  rssBytes: number | null
  activePtyCount: number
  activeWorkspaceCount: number
  bufferedLogs: number
  trackedMetricKeys: number
}

export interface TelemetrySnapshot {
  storageDir: string
  logFilePath: string
  metricsFilePath: string
  sessionStartedAtMs: number
  uptimeMs: number
  totalLogs: number
  totalErrors: number
  totalWarnings: number
  slowOperations: TelemetryLogEntry[]
  metrics: TelemetryMetricSummary[]
  recentLogs: TelemetryLogEntry[]
  processStats: TelemetryProcessStats
}

export interface TelemetryQueryParams {
  source?: TelemetrySource
  level?: TelemetryLevel
  domain?: TelemetryDomain
  search?: string
  limit?: number
  sinceId?: number
}

export interface TelemetryQueryResult {
  entries: TelemetryLogEntry[]
  totalBuffered: number
  nextCursorId: number
  storageDir: string
  logFilePath: string
}

export interface TelemetryIngestResult {
  accepted: number
}

export interface TelemetryClearResult {
  cleared: boolean
}

export interface TelemetryExportResult {
  storageDir: string
  logFilePath: string
  metricsFilePath: string
  entryCount: number
}

export interface HarpiaTelemetryDebugHandle {
  snapshot: () => Promise<TelemetrySnapshot>
  query: (params?: TelemetryQueryParams) => Promise<TelemetryQueryResult>
  clear: () => Promise<TelemetryClearResult>
  getLocalLogs: () => TelemetryLogEntry[]
  flush: () => Promise<void>
}

declare global {
  interface Window {
    __harpiaTelemetry?: HarpiaTelemetryDebugHandle
  }
}

interface LayoutShiftEntry extends PerformanceEntry {
  value: number
  hadRecentInput: boolean
}

const FLUSH_INTERVAL_MS = 1500
const FLUSH_BATCH_THRESHOLD = 30
const MAX_LOCAL_RING_BUFFER = 500
const MAX_PENDING_QUEUE = 500
const MAX_CONSECUTIVE_FLUSH_FAILURES = 5
const LONGTASK_THRESHOLD_MS = 50
const SLOW_RESOURCE_THRESHOLD_MS = 150
const LAYOUT_SHIFT_THRESHOLD = 0.05
const MAX_MESSAGE_CHARS = 1000

function truncateString(value: string, maxLen = MAX_MESSAGE_CHARS): string {
  if (value.length <= maxLen) return value
  return `${value.slice(0, maxLen)}…`
}

function formatUnknownError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return {
      message: truncateString(err.message || err.name || 'Error'),
      stack: err.stack ? truncateString(err.stack, 1500) : undefined
    }
  }
  if (typeof err === 'string') {
    return { message: truncateString(err) }
  }
  try {
    return { message: truncateString(JSON.stringify(err)) }
  } catch {
    return { message: truncateString(String(err)) }
  }
}

function formatConsoleArgs(args: unknown[]): string {
  const parts: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (typeof arg === 'string') {
      parts.push(arg)
    } else if (arg instanceof Error) {
      parts.push(`${arg.name}: ${arg.message}`)
    } else if (arg === null || arg === undefined || typeof arg === 'number' || typeof arg === 'boolean') {
      parts.push(String(arg))
    } else {
      try {
        parts.push(JSON.stringify(arg))
      } catch {
        parts.push(Object.prototype.toString.call(arg))
      }
    }
    if (parts.join(' ').length > MAX_MESSAGE_CHARS) {
      break
    }
  }
  return truncateString(parts.join(' '))
}

class HarpiaTelemetryController {
  private transport: HarpiaTransport | null = null
  private observersInstalled = false
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private flushing = false
  private consecutiveFlushFailures = 0
  private clearEpoch = 0
  private inConsoleInterceptor = false
  private nextLocalId = 1
  private readonly pendingBatch: TelemetryIngestItem[] = []
  private readonly localRingBuffer: TelemetryLogEntry[] = []
  private readonly sessionStartedAtMs = Date.now()

  init(transport: HarpiaTransport): void {
    this.transport = transport
    this.installObserversOnce()
    this.ensureFlushTimer()
    this.exposeWindowDebugHandle()
    if (this.pendingBatch.length > 0) {
      void this.flush()
    }
  }

  getTransport(): HarpiaTransport | null {
    return this.transport
  }

  recordLog(item: TelemetryIngestItem): void {
    const timestampMs = item.timestampMs ?? Date.now()
    const status =
      item.status !== undefined
        ? item.status
        : item.ok === false
          ? 'error'
          : item.ok === true
            ? 'ok'
            : null
    const normalized: TelemetryIngestItem = {
      timestampMs,
      level: item.level,
      domain: item.domain,
      event: item.event,
      message: truncateString(item.message),
      durationMs: item.durationMs ?? null,
      ok: item.ok ?? null,
      status,
      attributes: item.attributes ?? null
    }

    const localEntry: TelemetryLogEntry = {
      id: this.nextLocalId++,
      timestampMs,
      source: 'frontend',
      level: normalized.level,
      domain: normalized.domain,
      event: normalized.event,
      message: normalized.message,
      durationMs: normalized.durationMs,
      ok: normalized.ok,
      attributes: normalized.attributes
    }

    this.localRingBuffer.push(localEntry)
    if (this.localRingBuffer.length > MAX_LOCAL_RING_BUFFER) {
      this.localRingBuffer.splice(0, this.localRingBuffer.length - MAX_LOCAL_RING_BUFFER)
    }

    this.pendingBatch.push(normalized)
    if (this.pendingBatch.length > MAX_PENDING_QUEUE) {
      this.pendingBatch.splice(0, this.pendingBatch.length - MAX_PENDING_QUEUE)
    }

    if (this.pendingBatch.length >= FLUSH_BATCH_THRESHOLD) {
      void this.flush()
    }
  }

  recordDuration(
    domain: TelemetryDomain,
    event: string,
    durationMs: number,
    ok: boolean,
    message?: string,
    attributes?: Record<string, unknown>
  ): void {
    const rounded = Math.round(durationMs * 100) / 100
    const level: TelemetryLevel = !ok ? 'error' : rounded >= 500 ? 'warn' : 'info'
    this.recordLog({
      level,
      domain,
      event,
      message: message ?? `${event} (${rounded}ms)`,
      durationMs: rounded,
      ok,
      attributes: attributes ?? null
    })
  }

  recordLazyLoad(
    chunkName: string,
    durationMs: number,
    ok: boolean,
    error?: unknown
  ): void {
    const rounded = Math.round(durationMs * 100) / 100
    const errInfo = error !== undefined ? formatUnknownError(error) : null
    const level: TelemetryLevel = !ok ? 'error' : rounded >= 250 ? 'warn' : 'info'
    this.recordLog({
      level,
      domain: 'lazy',
      event: `lazy.${chunkName}`,
      message: ok
        ? `Loaded chunk ${chunkName} in ${rounded}ms`
        : `Failed to load chunk ${chunkName}: ${errInfo?.message ?? 'unknown error'}`,
      durationMs: rounded,
      ok,
      attributes: {
        chunkName,
        ...(errInfo?.stack ? { stack: errInfo.stack } : {})
      }
    })
  }

  recordRpcCall(
    method: string,
    durationMs: number,
    ok: boolean,
    error?: unknown
  ): void {
    if (method.startsWith('telemetry.')) {
      return
    }
    const rounded = Math.round(durationMs * 100) / 100
    const errInfo = error !== undefined ? formatUnknownError(error) : null
    const level: TelemetryLevel = !ok ? 'error' : rounded >= 250 ? 'warn' : 'debug'
    this.recordLog({
      level,
      domain: 'rpc',
      event: method,
      message: ok
        ? `RPC ${method} completed in ${rounded}ms`
        : `RPC ${method} failed: ${errInfo?.message ?? 'unknown error'}`,
      durationMs: rounded,
      ok,
      attributes: {
        method,
        ...(errInfo?.stack ? { stack: errInfo.stack } : {})
      }
    })
  }

  getLocalLogs(): TelemetryLogEntry[] {
    return this.localRingBuffer.slice()
  }

  async flush(): Promise<void> {
    if (this.flushing || this.pendingBatch.length === 0 || !this.transport) {
      return
    }
    const batch = this.pendingBatch.splice(0, FLUSH_BATCH_THRESHOLD * 2)
    const wireItems: TelemetryWireIngestItem[] = batch.map((item) => ({
      timestampMs: item.timestampMs ?? null,
      level: item.level,
      source: 'frontend',
      domain: item.domain,
      event: item.event,
      message: item.message,
      durationMs: item.durationMs ?? null,
      status:
        item.status !== undefined
          ? item.status
          : item.ok === false
            ? 'error'
            : item.ok === true
              ? 'ok'
              : null,
      attributes: item.attributes ?? null
    }))
    this.flushing = true
    const flushEpoch = this.clearEpoch
    try {
      await this.transport.call<TelemetryIngestResult>('telemetry.ingest', { items: wireItems })
      this.consecutiveFlushFailures = 0
    } catch {
      if (this.clearEpoch === flushEpoch) {
        this.consecutiveFlushFailures += 1
        if (this.consecutiveFlushFailures <= MAX_CONSECUTIVE_FLUSH_FAILURES) {
          const merged = [...batch, ...this.pendingBatch]
          this.pendingBatch.length = 0
          if (merged.length > MAX_PENDING_QUEUE) {
            this.pendingBatch.push(...merged.slice(merged.length - MAX_PENDING_QUEUE))
          } else {
            this.pendingBatch.push(...merged)
          }
        }
      }
      // Backend may not be ready or telemetry RPC unavailable; never throw or log recursively.
    } finally {
      this.flushing = false
    }
  }

  async snapshot(): Promise<TelemetrySnapshot> {
    if (!this.transport) {
      return this.buildFallbackSnapshot()
    }
    await this.flush()
    return this.transport.call<TelemetrySnapshot>('telemetry.snapshot', {})
  }

  async query(params: TelemetryQueryParams = {}): Promise<TelemetryQueryResult> {
    if (!this.transport) {
      const filtered = this.filterLocalLogs(params)
      return {
        entries: filtered,
        totalBuffered: this.localRingBuffer.length,
        nextCursorId: this.nextLocalId,
        storageDir: '(local fallback, backend disconnected)',
        logFilePath: ''
      }
    }
    await this.flush()
    return this.transport.call<TelemetryQueryResult>('telemetry.query', params)
  }

  async clear(): Promise<TelemetryClearResult> {
    this.clearEpoch += 1
    this.consecutiveFlushFailures = 0
    this.localRingBuffer.length = 0
    this.pendingBatch.length = 0
    if (!this.transport) {
      return { cleared: true }
    }
    return this.transport.call<TelemetryClearResult>('telemetry.clear', {})
  }

  async exportLogs(): Promise<TelemetryExportResult> {
    if (!this.transport) {
      return {
        storageDir: '',
        logFilePath: '',
        metricsFilePath: '',
        entryCount: this.localRingBuffer.length
      }
    }
    await this.flush()
    return this.transport.call<TelemetryExportResult>('telemetry.export', {})
  }

  private filterLocalLogs(params: TelemetryQueryParams): TelemetryLogEntry[] {
    const searchLower = params.search?.trim().toLowerCase() ?? ''
    const out = this.localRingBuffer.filter((entry) => {
      if (params.source && entry.source !== params.source) return false
      if (params.level && entry.level !== params.level) return false
      if (params.domain && entry.domain !== params.domain) return false
      if (params.sinceId !== undefined && entry.id <= params.sinceId) return false
      if (searchLower) {
        const hay = `${entry.event} ${entry.message}`.toLowerCase()
        if (!hay.includes(searchLower)) return false
      }
      return true
    })
    const limit = params.limit ?? 200
    return out.slice(-limit).reverse()
  }

  private buildFallbackSnapshot(): TelemetrySnapshot {
    let totalErrors = 0
    let totalWarnings = 0
    const slowOperations: TelemetryLogEntry[] = []
    for (const entry of this.localRingBuffer) {
      if (entry.level === 'error') totalErrors += 1
      if (entry.level === 'warn') totalWarnings += 1
      if (typeof entry.durationMs === 'number' && entry.durationMs >= 50) {
        slowOperations.push(entry)
      }
    }
    slowOperations.sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
    return {
      storageDir: '(local fallback, backend disconnected)',
      logFilePath: '',
      metricsFilePath: '',
      sessionStartedAtMs: this.sessionStartedAtMs,
      uptimeMs: Date.now() - this.sessionStartedAtMs,
      totalLogs: this.localRingBuffer.length,
      totalErrors,
      totalWarnings,
      slowOperations: slowOperations.slice(0, 25),
      metrics: [],
      recentLogs: this.localRingBuffer.slice(-50).reverse(),
      processStats: {
        rssBytes: null,
        activePtyCount: 0,
        activeWorkspaceCount: 0,
        bufferedLogs: this.localRingBuffer.length,
        trackedMetricKeys: 0
      }
    }
  }

  private ensureFlushTimer(): void {
    if (this.flushTimer !== null || typeof globalThis.setInterval !== 'function') {
      return
    }
    this.flushTimer = globalThis.setInterval(() => {
      if (this.pendingBatch.length > 0) {
        void this.flush()
      }
    }, FLUSH_INTERVAL_MS)
  }

  private exposeWindowDebugHandle(): void {
    if (typeof window === 'undefined') return
    window.__harpiaTelemetry = {
      snapshot: () => this.snapshot(),
      query: (params) => this.query(params),
      clear: () => this.clear(),
      getLocalLogs: () => this.getLocalLogs(),
      flush: () => this.flush()
    }
  }

  private installObserversOnce(): void {
    if (this.observersInstalled || typeof window === 'undefined') {
      return
    }
    this.observersInstalled = true

    this.installPerformanceObservers()
    this.installErrorListeners()
    this.installConsoleInterceptors()
    this.installLifecycleFlushListeners()
  }

  private installPerformanceObservers(): void {
    if (typeof PerformanceObserver === 'undefined') {
      return
    }

    // 1. Long tasks (> 50ms main-thread blocks)
    try {
      const longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration > LONGTASK_THRESHOLD_MS) {
            const rounded = Math.round(entry.duration * 100) / 100
            this.recordLog({
              level: 'warn',
              domain: 'perf',
              event: 'longtask',
              message: `Main thread blocked for ${rounded}ms`,
              durationMs: rounded,
              ok: true,
              attributes: {
                name: entry.name,
                startTime: Math.round(entry.startTime)
              }
            })
          }
        }
      })
      longTaskObserver.observe({ type: 'longtask', buffered: true })
    } catch {
      // Unsupported entryType in current WebView/browser.
    }

    // 2. Paint timings (first-paint, first-contentful-paint)
    try {
      const paintObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const rounded = Math.round(entry.startTime * 100) / 100
          this.recordLog({
            level: 'info',
            domain: 'perf',
            event: entry.name,
            message: `${entry.name} at ${rounded}ms`,
            durationMs: rounded,
            ok: true
          })
        }
      })
      paintObserver.observe({ type: 'paint', buffered: true })
    } catch {
      // Unsupported entryType.
    }

    // 3. Cumulative layout shift spikes (> 0.05 without recent input)
    try {
      const clsObserver = new PerformanceObserver((list) => {
        for (const rawEntry of list.getEntries()) {
          const entry = rawEntry as LayoutShiftEntry
          if (!entry.hadRecentInput && typeof entry.value === 'number' && entry.value > LAYOUT_SHIFT_THRESHOLD) {
            const score = Math.round(entry.value * 1000) / 1000
            this.recordLog({
              level: 'warn',
              domain: 'perf',
              event: 'layout-shift',
              message: `Layout shift detected (score ${score})`,
              ok: true,
              attributes: {
                value: score,
                startTime: Math.round(entry.startTime)
              }
            })
          }
        }
      })
      clsObserver.observe({ type: 'layout-shift', buffered: true })
    } catch {
      // Unsupported entryType.
    }

    // 4. Slow resources (> 250ms, or > 2500ms for Vite dev unbundled ESM module queuing)
    try {
      const resourceObserver = new PerformanceObserver((list) => {
        for (const rawEntry of list.getEntries()) {
          const entry = rawEntry as PerformanceResourceTiming
          const isViteDevModule =
            Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV) &&
            (entry.name.includes('/@fs/') ||
              entry.name.includes('/node_modules/') ||
              /\.(ts|tsx|mjs)(\?|$)/.test(entry.name))
          const threshold = isViteDevModule ? 2500 : SLOW_RESOURCE_THRESHOLD_MS
          if (entry.duration > threshold) {
            const rounded = Math.round(entry.duration * 100) / 100
            const shortName = entry.name.split('/').slice(-2).join('/') || entry.name
            this.recordLog({
              level: 'warn',
              domain: 'lazy',
              event: 'slow-resource',
              message: `Slow resource ${shortName} (${rounded}ms)`,
              durationMs: rounded,
              ok: true,
              attributes: {
                name: entry.name,
                initiatorType: entry.initiatorType,
                transferSize: entry.transferSize
              }
            })
          }
        }
      })
      resourceObserver.observe({ type: 'resource', buffered: true })
    } catch {
      // Unsupported entryType.
    }
  }

  private installErrorListeners(): void {
    window.addEventListener('error', (event: ErrorEvent) => {
      const errInfo = event.error ? formatUnknownError(event.error) : { message: event.message || 'Uncaught error' }
      this.recordLog({
        level: 'error',
        domain: 'error',
        event: 'window.error',
        message: errInfo.message,
        ok: false,
        attributes: {
          filename: event.filename || undefined,
          lineno: event.lineno || undefined,
          colno: event.colno || undefined,
          ...(errInfo.stack ? { stack: errInfo.stack } : {})
        }
      })
    })

    window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
      const errInfo = formatUnknownError(event.reason)
      this.recordLog({
        level: 'error',
        domain: 'error',
        event: 'window.unhandledrejection',
        message: `Unhandled promise rejection: ${errInfo.message}`,
        ok: false,
        attributes: errInfo.stack ? { stack: errInfo.stack } : null
      })
    })
  }

  private installConsoleInterceptors(): void {
    const origError = console.error.bind(console)
    const origWarn = console.warn.bind(console)

    console.error = (...args: unknown[]) => {
      origError(...args)
      if (this.inConsoleInterceptor) return
      this.inConsoleInterceptor = true
      try {
        this.recordLog({
          level: 'error',
          domain: 'ui',
          event: 'console.error',
          message: formatConsoleArgs(args),
          ok: false
        })
      } catch {
        // Never break console.error
      } finally {
        this.inConsoleInterceptor = false
      }
    }

    console.warn = (...args: unknown[]) => {
      origWarn(...args)
      if (this.inConsoleInterceptor) return
      this.inConsoleInterceptor = true
      try {
        this.recordLog({
          level: 'warn',
          domain: 'ui',
          event: 'console.warn',
          message: formatConsoleArgs(args),
          ok: true
        })
      } catch {
        // Never break console.warn
      } finally {
        this.inConsoleInterceptor = false
      }
    }
  }

  private installLifecycleFlushListeners(): void {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          void this.flush()
        }
      })
    }
    window.addEventListener('pagehide', () => {
      void this.flush()
    })
  }
}

export const harpiaTelemetry = new HarpiaTelemetryController()

export function recordLog(item: TelemetryIngestItem): void {
  harpiaTelemetry.recordLog(item)
}

export function recordDuration(
  domain: TelemetryDomain,
  event: string,
  durationMs: number,
  ok: boolean,
  message?: string,
  attributes?: Record<string, unknown>
): void {
  harpiaTelemetry.recordDuration(domain, event, durationMs, ok, message, attributes)
}

export function recordLazyLoad(
  chunkName: string,
  durationMs: number,
  ok: boolean,
  error?: unknown
): void {
  harpiaTelemetry.recordLazyLoad(chunkName, durationMs, ok, error)
}

export function recordRpcCall(
  method: string,
  durationMs: number,
  ok: boolean,
  error?: unknown
): void {
  harpiaTelemetry.recordRpcCall(method, durationMs, ok, error)
}

export function getTelemetryTransport(): HarpiaTransport | null {
  return harpiaTelemetry.getTransport()
}
