import { useAppShellServices } from './use-app-shell-services'

/** Mounts app-wide service hooks in a deferred chunk so they never block entry parse or first IPCs. */
export function AppShellServicesHost(): null {
  useAppShellServices()
  return null
}
