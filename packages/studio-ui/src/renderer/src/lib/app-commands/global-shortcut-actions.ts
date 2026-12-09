import { toast } from 'sonner'
import { useAppStore } from '../../store/index'
import { applyUIZoom } from '../../app-shell/chrome/ui-zoom'
import { dispatchZoomLevelChanged } from '../../app-shell/chrome/zoom-events'
import { uiZoomFactorFromLevel } from '../../../../shared/app-lifecycle/windows/ui-zoom-level'
import { getVisibleWorktreeShortcutTargets } from '@/components/sidebar/worktree-list/listing/visible-worktrees'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { TOGGLE_FLOATING_TERMINAL_EVENT } from '@/components/floating-terminal/workspace/floating-workspace-open-intent'
import { TOGGLE_QUICK_COMMANDS_MENU_EVENT } from '@/lib/terminal/quick-commands/quick-commands-menu-events'
import { openNewWorkspaceFromShortcut } from '../../hooks/app-commands/new-workspace-command'
import { toggleAgentDashboardFromShortcut } from '../../hooks/app-commands/agent-dashboard-command'
import { restartHarpiaInterface } from './restart-interface'

const MIN_UI_ZOOM_LEVEL = -2
const MAX_UI_ZOOM_LEVEL = 4
const UI_ZOOM_STEP = 0.5

export function toggleCommandPalette(): void {
  const store = useAppStore.getState()
  if (store.activeModal === 'command-palette') {
    store.closeModal()
    return
  }
  store.openModal('command-palette')
}

export function openCommandPalette(): void {
  const store = useAppStore.getState()
  if (store.activeModal !== 'command-palette') {
    store.openModal('command-palette')
  }
}

export function toggleSettingsView(): void {
  const store = useAppStore.getState()
  if (store.activeView === 'settings') {
    store.closeSettingsPage()
    return
  }
  store.openSettingsPage()
}

export function openKeyboardShortcutsSettings(): void {
  const store = useAppStore.getState()
  store.openSettingsTarget({ pane: 'shortcuts', repoId: null })
  store.openSettingsPage()
}

export function openSettingsPane(pane: string): void {
  const store = useAppStore.getState()
  store.openSettingsTarget({ pane, repoId: null })
  store.openSettingsPage()
}

export function toggleAppTheme(): void {
  const store = useAppStore.getState()
  const current = store.settings?.theme ?? 'dark'
  const isCurrentlyDark =
    current === 'dark' ||
    (current === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  const nextTheme = isCurrentlyDark ? 'light' : 'dark'
  void store.updateSettings({ theme: nextTheme })
  toast.info(nextTheme === 'dark' ? 'Switched to Dark theme' : 'Switched to Light theme', {
    id: 'harpia-theme-toggle',
    duration: 1800
  })
}

export function stepUiZoom(direction: 'in' | 'out' | 'reset'): void {
  const current = window.api?.ui?.getZoomLevel?.() ?? 0
  const next =
    direction === 'reset'
      ? 0
      : Math.max(
          MIN_UI_ZOOM_LEVEL,
          Math.min(MAX_UI_ZOOM_LEVEL, current + (direction === 'in' ? UI_ZOOM_STEP : -UI_ZOOM_STEP))
        )
  applyUIZoom(next)
  const percent = Math.round(uiZoomFactorFromLevel(next) * 100)
  dispatchZoomLevelChanged('ui', percent)
}

export function toggleStatusBarVisibility(): void {
  const store = useAppStore.getState()
  store.setStatusBarVisible(!store.statusBarVisible)
}

export function toggleWorktreeJumpPalette(): void {
  const store = useAppStore.getState()
  if (store.activeModal === 'worktree-palette') {
    store.closeModal()
    return
  }
  store.openModal('worktree-palette')
}

export function openQuickOpenForActiveWorktree(): boolean {
  const store = useAppStore.getState()
  if (store.activeView === 'terminal' && store.activeWorktreeId !== null) {
    store.openModal('quick-open')
    return true
  }
  return false
}

export function createNewWorkspaceFromCommand(): void {
  const store = useAppStore.getState()
  openNewWorkspaceFromShortcut(store)
}

export function toggleFloatingTerminalFromCommand(): void {
  window.dispatchEvent(new CustomEvent(TOGGLE_FLOATING_TERMINAL_EVENT))
}

export function toggleQuickCommandsMenuFromCommand(): void {
  window.dispatchEvent(new CustomEvent(TOGGLE_QUICK_COMMANDS_MENU_EVENT))
}

export function toggleAgentDashboardFromCommand(): void {
  toggleAgentDashboardFromShortcut(useAppStore.getState(), () => {
    void window.api.dashboard.openPopout()
  })
}

export function navigateWorktreeRelative(direction: 'up' | 'down'): boolean {
  const store = useAppStore.getState()
  const visibleTargets = getVisibleWorktreeShortcutTargets()
  if (visibleTargets.length === 0) {
    return false
  }
  const currentIndex = visibleTargets.findIndex((target) => target.id === store.activeWorktreeId)
  const nextIndex =
    currentIndex === -1
      ? 0
      : (currentIndex + (direction === 'down' ? 1 : -1) + visibleTargets.length) %
        visibleTargets.length
  const target = visibleTargets[nextIndex]
  if (!target) {
    return false
  }
  activateAndRevealWorkspace(target.id, {
    navigationIntent: 'user-open',
    showWorkspaceList: true,
    ...(target.executionHostId ? { executionHostId: target.executionHostId } : {})
  })
  return true
}

export function jumpToWorktreeByIndex(index: number): boolean {
  const store = useAppStore.getState()
  if (store.activeView !== 'terminal') {
    return false
  }
  const visibleTargets = getVisibleWorktreeShortcutTargets()
  const target = visibleTargets[index]
  if (!target) {
    return false
  }
  activateAndRevealWorkspace(target.id, {
    navigationIntent: 'user-open',
    showWorkspaceList: true,
    ...(target.executionHostId ? { executionHostId: target.executionHostId } : {})
  })
  return true
}

export function restartInterfaceFromCommand(): void {
  restartHarpiaInterface({ announce: true })
}
