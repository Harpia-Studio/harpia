import { useEffect } from 'react'
import { useAppStore } from '../renderer/src/store'

const SPLASH_RENDERER_FALLBACK_MS = 3_500

let shellMounted = false
let readySignaled = false
const shellMountListeners = new Set<() => void>()

export function notifyWorkspaceShellMounted(): void {
  if (shellMounted) return
  shellMounted = true
  for (const listener of shellMountListeners) {
    listener()
  }
  shellMountListeners.clear()
}

function subscribeWorkspaceShellMounted(listener: () => void): () => void {
  if (shellMounted) {
    listener()
    return () => {}
  }
  shellMountListeners.add(listener)
  return () => {
    shellMountListeners.delete(listener)
  }
}

export function resetDesktopSplashHandoffForTests(): void {
  shellMounted = false
  readySignaled = false
  shellMountListeners.clear()
}

export function signalDesktopAppReady(): void {
  if (readySignaled || typeof window === 'undefined') return
  readySignaled = true
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__?: {
        invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>
      }
    }
  ).__TAURI_INTERNALS__
  if (!internals?.invoke) return
  const reducedMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  void internals.invoke('harpia_app_ready', { reducedMotion }).catch(() => {})
}

function scheduleAfterNextPaint(callback: () => void): () => void {
  let frame1 = 0
  let frame2 = 0
  let cancelled = false
  frame1 = window.requestAnimationFrame(() => {
    if (cancelled) return
    frame2 = window.requestAnimationFrame(() => {
      if (!cancelled) callback()
    })
  })
  return () => {
    cancelled = true
    window.cancelAnimationFrame(frame1)
    window.cancelAnimationFrame(frame2)
  }
}

/** Signals Tauri to reveal the hidden main window once persisted UI and the workspace shell have painted. */
export function DesktopSplashReadySignal(): null {
  const persistedUIReady = useAppStore((s) => s.persistedUIReady)

  useEffect(() => {
    const fallbackTimer = window.setTimeout(() => {
      signalDesktopAppReady()
    }, SPLASH_RENDERER_FALLBACK_MS)
    return () => window.clearTimeout(fallbackTimer)
  }, [])

  useEffect(() => {
    if (!persistedUIReady || readySignaled) return
    let cancelPaint: (() => void) | null = null
    const unsub = subscribeWorkspaceShellMounted(() => {
      cancelPaint = scheduleAfterNextPaint(signalDesktopAppReady)
    })
    return () => {
      unsub()
      cancelPaint?.()
    }
  }, [persistedUIReady])

  return null
}
