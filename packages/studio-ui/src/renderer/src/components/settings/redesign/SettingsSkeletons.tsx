import { Skeleton, TopProgressBar, useDelayedLoading } from '@/components/ui/skeleton'

export type SettingsSkeletonVariant =
  | 'quick-setup'
  | 'plugins'
  | 'mcp'
  | 'cli'
  | 'metrics'
  | 'editor'
  | 'ai-memory'
  | 'form'

export function resolveSettingsSkeletonVariant(
  hubOrSectionId: string,
  mcpPluginsView: 'plugins' | 'mcp' = 'plugins'
): SettingsSkeletonVariant {
  switch (hubOrSectionId) {
    case 'quick-setup':
      return 'quick-setup'
    case 'mcp-plugins':
      return mcpPluginsView === 'mcp' ? 'mcp' : 'plugins'
    case 'plugins':
      return 'plugins'
    case 'mcp-servers':
      return 'mcp'
    case 'harpia-cli':
    case 'cli':
      return 'cli'
    case 'logs-metrics':
      return 'metrics'
    case 'global-rules':
      return 'editor'
    case 'ai-memory':
      return 'ai-memory'
    default:
      return 'form'
  }
}

function PaneHeaderSkeleton(): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Skeleton className="size-5 rounded-md" />
          <Skeleton className="h-6 w-44" />
        </div>
        <Skeleton className="h-4 w-72 max-w-full" />
      </div>
      <Skeleton className="h-8 w-24 rounded-md" />
    </div>
  )
}

function QuickSetupBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      {/* AI via MCP/CLI strip */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <div className="flex items-center gap-2.5">
          <Skeleton className="size-7 rounded-lg" />
          <div className="space-y-1.5">
            <Skeleton className="h-3.5 w-48" />
            <Skeleton className="h-3 w-64" />
          </div>
        </div>
        <Skeleton className="h-7 w-24 rounded-md" />
      </div>

      {/* Agents card */}
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-4 w-20" />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg" />
        </div>
        <div className="flex flex-wrap gap-1.5 pt-1">
          <Skeleton className="h-6 w-24 rounded-md" />
          <Skeleton className="h-6 w-20 rounded-md" />
          <Skeleton className="h-6 w-24 rounded-md" />
        </div>
      </div>

      {/* Built-in Agent Skills grid */}
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-7 w-24 rounded-md" />
        </div>
        <div className="grid gap-2 sm:grid-cols-3">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/70 px-3 py-2.5"
            >
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="h-6 w-14 rounded-md" />
            </div>
          ))}
        </div>
      </div>

      {/* MCP & Plugins + Global Rules */}
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <Skeleton className="h-4 w-32" />
          <div className="flex gap-2">
            <Skeleton className="h-7 w-20 rounded-md" />
            <Skeleton className="h-7 w-20 rounded-md" />
          </div>
        </div>
        <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background/60">
          {Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="flex items-center justify-between px-3 py-2.5">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-6 w-14 rounded-md" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function PluginsBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Skeleton className="h-8 w-full sm:w-72" />
        <Skeleton className="h-8 w-28" />
      </div>

      {Array.from({ length: 2 }).map((_, groupIdx) => (
        <div
          key={groupIdx}
          className="overflow-hidden rounded-xl border border-border bg-card"
        >
          <div className="flex items-center justify-between gap-3 border-b border-border bg-muted/20 px-4 py-3">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-4 w-16 rounded-md" />
              </div>
              <Skeleton className="h-3 w-56" />
            </div>
            <Skeleton className="h-7 w-16 rounded-md" />
          </div>

          <div className="divide-y divide-border">
            {Array.from({ length: 2 }).map((__, rowIdx) => (
              <div key={rowIdx} className="flex items-start justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-4 w-36" />
                    <Skeleton className="h-4 w-14 rounded-md" />
                  </div>
                  <Skeleton className="h-3.5 w-5/6" />
                </div>
                <Skeleton className="h-8 w-20 shrink-0 rounded-md" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

function McpBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Skeleton className="h-4 w-72 max-w-full" />
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-28 rounded-md" />
          <Skeleton className="h-8 w-32 rounded-md" />
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="divide-y divide-border">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div key={idx} className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex items-center gap-2">
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-4 w-12 rounded-md" />
                  <Skeleton className="h-4 w-20 rounded-md" />
                </div>
                <Skeleton className="h-3 w-72 max-w-full" />
              </div>
              <Skeleton className="h-8 w-24 shrink-0 rounded-md" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function CliBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2 border-b border-border pb-2.5">
        <Skeleton className="h-8 w-20 rounded-lg" />
        <Skeleton className="h-8 w-16 rounded-lg" />
        <Skeleton className="h-8 w-32 rounded-lg" />
        <Skeleton className="h-8 w-32 rounded-lg" />
      </div>

      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <Skeleton className="h-4 w-44" />
          <Skeleton className="h-7 w-24 rounded-md" />
        </div>
        <Skeleton className="h-28 w-full rounded-lg" />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div key={idx} className="space-y-2 rounded-xl border border-border bg-card p-4">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-4/5" />
          </div>
        ))}
      </div>
    </div>
  )
}

function MetricsBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2 border-b border-border pb-2.5">
        <Skeleton className="h-8 w-24 rounded-lg" />
        <Skeleton className="h-8 w-24 rounded-lg" />
        <Skeleton className="h-8 w-28 rounded-lg" />
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div key={idx} className="space-y-2 rounded-xl border border-border bg-card p-3.5">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-6 w-16" />
          </div>
        ))}
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="divide-y divide-border">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div key={idx} className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="flex items-center gap-3">
                <Skeleton className="h-4 w-14 rounded-md" />
                <Skeleton className="h-3.5 w-64 max-w-full" />
              </div>
              <Skeleton className="h-3.5 w-16" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function EditorBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Skeleton className="h-4 w-56" />
        <div className="flex items-center gap-2">
          <Skeleton className="h-8 w-20 rounded-md" />
          <Skeleton className="h-8 w-24 rounded-md" />
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl border border-border bg-card p-4">
        <Skeleton className="h-3.5 w-2/3" />
        <Skeleton className="h-3.5 w-1/2" />
        <Skeleton className="h-3.5 w-5/6" />
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-3.5 w-2/5" />
        <Skeleton className="h-24 w-full rounded-lg" />
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="divide-y divide-border">
          {Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="flex items-center justify-between px-4 py-3">
              <div className="space-y-1.5">
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-3 w-48" />
              </div>
              <Skeleton className="h-7 w-16 rounded-md" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function AiMemoryBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <div className="space-y-1.5">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-3 w-64" />
          </div>
          <Skeleton className="h-7 w-20 rounded-md" />
        </div>
        <div className="grid gap-2.5 sm:grid-cols-3">
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
        </div>
      </div>

      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <Skeleton className="h-4 w-44" />
        <div className="divide-y divide-border">
          {Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="flex items-center justify-between py-3">
              <div className="space-y-1.5">
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="h-3 w-60" />
              </div>
              <Skeleton className="h-6 w-11 rounded-full" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function FormBodySkeleton(): React.JSX.Element {
  return (
    <div className="space-y-4">
      {Array.from({ length: 2 }).map((_, cardIdx) => (
        <div
          key={cardIdx}
          className="overflow-hidden rounded-xl border border-border bg-card"
        >
          <div className="border-b border-border px-4 py-3">
            <Skeleton className="h-4 w-40" />
          </div>
          <div className="divide-y divide-border">
            {Array.from({ length: 3 }).map((__, rowIdx) => (
              <div key={rowIdx} className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-44" />
                  <Skeleton className="h-3 w-72 max-w-full" />
                </div>
                <Skeleton className="h-8 w-28 shrink-0 rounded-md" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

type SettingsPaneSkeletonProps = {
  variant?: SettingsSkeletonVariant
  /** When true, omits the top page title header (used inside pages that already render their own header). */
  compact?: boolean
  label?: string
}

/**
 * Geometry-matched skeleton for any Settings pane so content never jumps on load.
 */
export function SettingsPaneSkeleton({
  variant = 'form',
  compact = false,
  label = 'Loading settings section'
}: SettingsPaneSkeletonProps): React.JSX.Element {
  return (
    <div role="status" aria-live="polite" aria-label={label} className="space-y-5">
      <span className="sr-only">{label}</span>
      {!compact ? <PaneHeaderSkeleton /> : null}
      {variant === 'quick-setup' ? (
        <QuickSetupBodySkeleton />
      ) : variant === 'plugins' ? (
        <PluginsBodySkeleton />
      ) : variant === 'mcp' ? (
        <McpBodySkeleton />
      ) : variant === 'cli' ? (
        <CliBodySkeleton />
      ) : variant === 'metrics' ? (
        <MetricsBodySkeleton />
      ) : variant === 'editor' ? (
        <EditorBodySkeleton />
      ) : variant === 'ai-memory' ? (
        <AiMemoryBodySkeleton />
      ) : (
        <FormBodySkeleton />
      )}
    </div>
  )
}

type DelayedSettingsPaneSkeletonProps = {
  variant?: SettingsSkeletonVariant
  delayMs?: number
  label?: string
}

/**
 * Anti-flicker Suspense fallback: stays invisible for <120ms chunk loads, then reveals
 * a subtle top progress bar and geometry-matched skeleton.
 */
export function DelayedSettingsPaneSkeleton({
  variant = 'form',
  delayMs = 120,
  label = 'Loading settings section'
}: DelayedSettingsPaneSkeletonProps): React.JSX.Element | null {
  const visible = useDelayedLoading(true, delayMs, 260)
  if (!visible) {
    return null
  }
  return (
    <div className="space-y-4">
      <TopProgressBar active label={label} className="rounded-full" />
      <SettingsPaneSkeleton variant={variant} label={label} />
    </div>
  )
}

/**
 * Full Settings shell skeleton rendered while initial settings state boots.
 * Mirrors the exact sidebar (256px) + 48px breadcrumb header + main Quick Setup column.
 */
export function SettingsShellSkeleton({
  rootRef
}: {
  rootRef?: (node: HTMLDivElement | null) => void
}): React.JSX.Element {
  return (
    <div
      ref={rootRef}
      role="status"
      aria-live="polite"
      aria-label="Loading settings"
      className="settings-view-shell flex min-h-0 flex-1 overflow-hidden bg-background text-foreground"
    >
      <span className="sr-only">Loading settings</span>

      {/* Sidebar skeleton */}
      <aside className="flex w-[200px] shrink-0 flex-col border-r border-border bg-sidebar sm:w-[228px] lg:w-[256px]">
        <div className="flex h-12 shrink-0 items-center border-b border-border px-3">
          <Skeleton className="h-7 w-28 rounded-lg" />
        </div>
        <div className="p-3 pb-2">
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
        <div className="space-y-4 px-2.5 pt-2">
          <Skeleton className="h-9 w-full rounded-lg" />
          <div className="space-y-1.5 border-t border-border pt-3">
            <Skeleton className="mx-2 h-3 w-24" />
            {Array.from({ length: 6 }).map((_, idx) => (
              <Skeleton key={idx} className="h-8 w-full rounded-lg" />
            ))}
          </div>
          <div className="space-y-1.5 border-t border-border pt-3">
            <Skeleton className="mx-2 h-3 w-24" />
            {Array.from({ length: 5 }).map((_, idx) => (
              <Skeleton key={idx} className="h-8 w-full rounded-lg" />
            ))}
          </div>
        </div>
      </aside>

      {/* Main pane skeleton */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <header className="relative flex h-12 shrink-0 items-center border-b border-border px-4 sm:px-6">
          <div className="flex items-center gap-2">
            <Skeleton className="size-3.5 rounded-md" />
            <Skeleton className="h-3.5 w-16" />
            <Skeleton className="h-3.5 w-24" />
          </div>
          <TopProgressBar active label="Loading settings" className="absolute inset-x-0 bottom-0" />
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 pb-16 sm:px-6 sm:py-6">
          <div className="mx-auto w-full max-w-[840px]">
            <SettingsPaneSkeleton variant="quick-setup" label="Loading settings" />
          </div>
        </div>
      </main>
    </div>
  )
}
