import React from 'react'
import { AlertTriangle, Check, Copy, RefreshCw, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import { isLazyChunkLoadError } from '@/app-shell/startup/lazy-with-retry'
import { reportReactErrorBoundaryCrash } from '@/diagnostics/crash-reporting/react-error-boundary-reporting'
import type { ReactErrorBoundaryReportArgs } from '../../../../shared/crash-reporting/crash-reporting'
import { translate } from '@/i18n/i18n'
import { harpiaTelemetry } from '../../../../bridge/harpia-telemetry'

type BoundaryFallbackArgs = {
  error: Error | null
  reset: () => void
}

type Props = {
  boundaryId: string
  surface: ReactErrorBoundaryReportArgs['surface']
  children: React.ReactNode
  className?: string
  compact?: boolean
  reportAsCrash?: boolean
  resetKey?: string | number | boolean | null
  title?: string
  description?: string
  fallback?: (args: BoundaryFallbackArgs) => React.ReactNode
}

type State = {
  error: Error | null
  componentStack: string | null
  copied: boolean
  resetKey: Props['resetKey']
}

export class RecoverableRenderErrorBoundary extends React.Component<Props, State> {
  private copiedTimer: number | null = null

  state: State = { error: null, componentStack: null, copied: false, resetKey: this.props.resetKey }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (props.resetKey !== state.resetKey) {
      return { error: null, componentStack: null, copied: false, resetKey: props.resetKey }
    }
    return null
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentWillUnmount(): void {
    if (this.copiedTimer !== null) {
      window.clearTimeout(this.copiedTimer)
      this.copiedTimer = null
    }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    this.setState({ componentStack: errorInfo.componentStack ?? null })
    console.error(`[${this.props.boundaryId}] render crash contained by boundary`, error, errorInfo)
    harpiaTelemetry.recordLog({
      level: 'error',
      domain: 'error',
      event: 'react.error-boundary',
      message: `[${this.props.boundaryId}] ${error.name}: ${error.message}`,
      ok: false,
      attributes: {
        boundaryId: this.props.boundaryId,
        surface: this.props.surface,
        stack: error.stack ?? null,
        componentStack: errorInfo.componentStack ?? null
      }
    })
    if (this.props.reportAsCrash === false) {
      return
    }
    if (isLazyChunkLoadError(error)) {
      // Contained by this fallback; recovery breadcrumbs live on the load path.
      return
    }
    void reportReactErrorBoundaryCrash({
      boundaryId: this.props.boundaryId,
      surface: this.props.surface,
      error,
      errorInfo
    })
  }

  handleReset = (): void => {
    this.setState({ error: null, componentStack: null, copied: false })
  }

  handleRestart = (): void => {
    window.location.reload()
  }

  handleCopyError = (): void => {
    const err = this.state.error
    if (!err) return
    const cause = (err as { cause?: unknown }).cause
    const lines = [
      `Harpia Studio Renderer Error`,
      `Boundary: ${this.props.boundaryId} (${this.props.surface})`,
      `Timestamp: ${new Date().toISOString()}`,
      `Error: ${err.name}: ${err.message}`,
      ...(cause ? [`Cause: ${String(cause)}`] : []),
      ...(err.stack ? ['', 'Stack:', err.stack] : []),
      ...(this.state.componentStack ? ['', 'Component Stack:', this.state.componentStack.trim()] : [])
    ]
    const payload = lines.join('\n')
    const markCopied = () => {
      this.setState({ copied: true })
      if (this.copiedTimer !== null) window.clearTimeout(this.copiedTimer)
      this.copiedTimer = window.setTimeout(() => {
        this.setState({ copied: false })
        this.copiedTimer = null
      }, 2000)
    }
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(payload).then(markCopied).catch(() => {})
    }
  }

  render(): React.ReactNode {
    if (!this.state.error) {
      return this.props.children
    }

    if (this.props.fallback) {
      return this.props.fallback({ error: this.state.error, reset: this.handleReset })
    }

    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground',
          this.props.compact ? 'min-h-9 py-2' : 'h-full min-h-0 py-8',
          this.props.className
        )}
        role="alert"
      >
        <div className="flex size-8 items-center justify-center rounded-full border border-destructive/25 bg-destructive/10 text-destructive">
          <AlertTriangle className="size-4" />
        </div>
        <div className="space-y-1">
          <div className="font-medium text-foreground">
            {this.props.title ??
              translate(
                'auto.components.error.boundaries.RecoverableRenderErrorBoundary.ab855c11f4',
                'This part of Harpia hit an error.'
              )}
          </div>
          <div className="max-w-md text-xs">
            {this.props.description ??
              translate(
                'auto.components.error.boundaries.RecoverableRenderErrorBoundary.34a189ae0f',
                'The rest of the app is still running. Retry this surface or switch away and come back.'
              )}
          </div>
          {import.meta.env.DEV && this.state.error?.message ? (
            <pre className="mt-1 max-w-lg overflow-x-auto rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-left font-mono text-[11px] text-destructive">
              {this.state.error.name}: {this.state.error.message}
              {(this.state.error as { cause?: unknown }).cause
                ? `\nCause: ${String((this.state.error as { cause?: unknown }).cause)}`
                : ''}
            </pre>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={this.handleReset}>
            <RotateCw className="size-3.5" />
            {translate(
              'auto.components.error.boundaries.RecoverableRenderErrorBoundary.55001880db',
              'Retry'
            )}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={this.handleRestart}>
            <RefreshCw className="size-3.5" />
            {translate(
              'auto.components.error.boundaries.RecoverableRenderErrorBoundary.restart',
              'Restart'
            )}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={this.handleCopyError}>
            {this.state.copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
            {this.state.copied
              ? translate(
                  'auto.components.error.boundaries.RecoverableRenderErrorBoundary.copied',
                  'Copied'
                )
              : translate(
                  'auto.components.error.boundaries.RecoverableRenderErrorBoundary.copyError',
                  'Copy error'
                )}
          </Button>
        </div>
      </div>
    )
  }
}
