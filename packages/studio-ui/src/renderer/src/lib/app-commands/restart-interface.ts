import { toast } from 'sonner'

let restartInFlight = false

/**
 * Cleanly reloads the Harpia Studio UI so it passes through the pre-JS CAD Blueprint boot splash
 * and re-hydrates all runtime/transport state from scratch.
 */
export function restartHarpiaInterface(options?: { announce?: boolean }): void {
  if (restartInFlight) {
    return
  }
  restartInFlight = true

  if (options?.announce !== false) {
    toast.loading('Restarting Harpia Studio interface…', {
      id: 'harpia-restart-interface',
      duration: 2000
    })
  }

  // Short frame so the toast/close animation commits before the webview reloads into the boot splash.
  window.setTimeout(() => {
    window.location.reload()
  }, 120)
}
