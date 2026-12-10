import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Bot,
  Brain,
  CheckSquare,
  Command,
  FileSearch,
  FolderGit2,
  GitBranch,
  KeyRound,
  Keyboard,
  LayoutDashboard,
  MoonStar,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Plug,
  Plus,
  RefreshCw,
  Rocket,
  ScrollText,
  Search,
  Settings,
  Terminal,
  Trash2,
  Workflow,
  X,
  ZoomIn,
  ZoomOut,
  RotateCcw
} from 'lucide-react'
import { useAppStore } from '@/store/index'
import { cn } from '@/lib/class-names'
import { shortcutPlatform } from '@/app-shell/chrome/app-window-chrome'
import { getEffectiveKeybindingsForAction } from '../../../../shared/keybindings/effective'
import { formatKeybinding } from '../../../../shared/keybindings/formatting'
import type { KeybindingActionId } from '../../../../shared/keybindings/types'
import {
  createNewWorkspaceFromCommand,
  navigateWorktreeRelative,
  openKeyboardShortcutsSettings,
  openQuickOpenForActiveWorktree,
  openSettingsPane,
  restartInterfaceFromCommand,
  stepUiZoom,
  toggleAgentDashboardFromCommand,
  toggleAppTheme,
  toggleFloatingTerminalFromCommand,
  toggleQuickCommandsMenuFromCommand,
  toggleSettingsView,
  toggleStatusBarVisibility,
  toggleWorktreeJumpPalette
} from '@/lib/app-commands/global-shortcut-actions'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { getVisibleWorktreeShortcutTargets } from '@/components/sidebar/worktree-list/listing/visible-worktrees'
import {
  filterCommandPaletteEntries,
  readRecentCommandIds,
  recordRecentCommandId,
  type CommandPaletteCategory,
  type CommandPaletteEntry
} from './command-palette-model'

type IconComponent = React.ComponentType<{ className?: string }>

const ICON_BY_COMMAND_ID: Record<string, IconComponent> = {
  'sys.restart-interface': RefreshCw,
  'sys.toggle-theme': MoonStar,
  'sys.open-shortcuts': Keyboard,
  'sys.open-settings': Settings,
  'sys.zoom-in': ZoomIn,
  'sys.zoom-out': ZoomOut,
  'sys.zoom-reset': RotateCcw,
  'sys.toggle-status-bar': PanelBottom,
  'nav.search-everything': Search,
  'nav.quick-open': FileSearch,
  'nav.toggle-left-sidebar': PanelLeft,
  'nav.toggle-right-sidebar': PanelRight,
  'nav.show-explorer': FolderGit2,
  'nav.show-search': Search,
  'nav.show-source-control': GitBranch,
  'nav.show-checks': CheckSquare,
  'nav.show-ports': Activity,
  'nav.toggle-floating-terminal': Terminal,
  'nav.quick-commands': Command,
  'nav.toggle-dashboard': LayoutDashboard,
  'nav.open-tasks': CheckSquare,
  'nav.open-plugins': Plug,
  'nav.history-back': ArrowLeft,
  'nav.history-forward': ArrowRight,
  'nav.prev-worktree': ArrowLeft,
  'nav.next-worktree': ArrowRight,
  'ws.create': Plus,
  'ws.add-repo': FolderGit2,
  'ws.cleanup': Trash2,
  'settings.quick-setup': Rocket,
  'settings.secrets-vault': KeyRound,
  'settings.ai-memory': Brain,
  'settings.global-rules': ScrollText,
  'settings.orchestration': Workflow,
  'settings.mcp-plugins': Plug,
  'settings.harpia-cli': Terminal,
  'settings.agents': Bot
}

const CATEGORY_BADGE_CLASS: Record<CommandPaletteCategory, string> = {
  System: 'border-harpia-rust-ring/60 bg-harpia-rust-soft/60 text-harpia-rust-ink',
  Navigation: 'border-border/80 bg-muted/60 text-muted-foreground',
  Workspace: 'border-border/80 bg-muted/60 text-muted-foreground',
  Settings: 'border-border/80 bg-muted/60 text-muted-foreground'
}

export function CommandPaletteModal(): React.JSX.Element | null {
  const open = useAppStore((s) => s.activeModal === 'command-palette')
  const closeModal = useAppStore((s) => s.closeModal)
  const keybindings = useAppStore((s) => s.keybindings)
  const activeWorktreeId = useAppStore((s) => s.activeWorktreeId)
  const theme = useAppStore((s) => s.settings?.theme ?? 'dark')
  const statusBarVisible = useAppStore((s) => s.statusBarVisible)

  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [recentIds, setRecentIds] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement | null>(null)
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveIndex(0)
    setRecentIds(readRecentCommandIds())
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  const formatActionShortcut = (actionId?: KeybindingActionId): string | null => {
    if (!actionId) return null
    const bindings = getEffectiveKeybindingsForAction(actionId, shortcutPlatform, keybindings)
    if (bindings.length === 0) return null
    return formatKeybinding(bindings[0], shortcutPlatform)
  }

  const allEntries = useMemo<CommandPaletteEntry[]>(() => {
    if (!open) return []

    const closeThen = (fn: () => void) => () => {
      closeModal()
      fn()
    }

    const coreCommands: CommandPaletteEntry[] = [
      {
        id: 'sys.restart-interface',
        title: 'Restart Interface',
        subtitle: 'Reload Harpia Studio UI through the boot loading screen',
        category: 'System',
        actionId: 'app.restartInterface',
        keywords: [
          'restart',
          'reload',
          'interface',
          'ui',
          'refresh',
          'boot',
          'splash',
          'loading',
          'recarregar',
          'reiniciar'
        ],
        run: closeThen(() => restartInterfaceFromCommand())
      },
      {
        id: 'sys.open-shortcuts',
        title: 'Open Keyboard Shortcuts',
        subtitle: 'View, search, and customize all Harpia Studio hotkeys',
        category: 'System',
        actionId: 'app.shortcuts',
        keywords: ['shortcuts', 'keybindings', 'hotkeys', 'keyboard', 'atalhos', 'teclas'],
        run: closeThen(() => openKeyboardShortcutsSettings())
      },
      {
        id: 'sys.open-settings',
        title: 'Open Settings',
        subtitle: 'Configure agents, vault, memory, shortcuts, and appearance',
        category: 'System',
        actionId: 'app.settings',
        keywords: ['settings', 'preferences', 'config', 'configuracoes'],
        run: closeThen(() => toggleSettingsView())
      },
      {
        id: 'sys.toggle-theme',
        title: theme === 'light' ? 'Switch to Dark Theme' : 'Switch to Light Theme',
        subtitle: 'Toggle between dark and light interface themes',
        category: 'System',
        actionId: 'app.toggleTheme',
        keywords: ['theme', 'dark', 'light', 'appearance', 'mode', 'tema', 'escuro', 'claro'],
        run: closeThen(() => toggleAppTheme())
      },
      {
        id: 'sys.zoom-in',
        title: 'Zoom In Interface',
        subtitle: 'Increase UI scale',
        category: 'System',
        actionId: 'zoom.in',
        keywords: ['zoom', 'in', 'larger', 'scale', 'aumentar'],
        run: closeThen(() => stepUiZoom('in'))
      },
      {
        id: 'sys.zoom-out',
        title: 'Zoom Out Interface',
        subtitle: 'Decrease UI scale',
        category: 'System',
        actionId: 'zoom.out',
        keywords: ['zoom', 'out', 'smaller', 'scale', 'diminuir'],
        run: closeThen(() => stepUiZoom('out'))
      },
      {
        id: 'sys.zoom-reset',
        title: 'Reset Interface Zoom',
        subtitle: 'Restore default 100% UI scale',
        category: 'System',
        actionId: 'zoom.reset',
        keywords: ['zoom', 'reset', '100%', 'default', 'scale'],
        run: closeThen(() => stepUiZoom('reset'))
      },
      {
        id: 'sys.toggle-status-bar',
        title: statusBarVisible ? 'Hide Status Bar' : 'Show Status Bar',
        subtitle: 'Toggle the bottom status bar',
        category: 'System',
        actionId: 'app.statusBar.toggle',
        keywords: ['status', 'bar', 'footer', 'bottom', 'toggle'],
        run: closeThen(() => toggleStatusBarVisibility())
      },
      {
        id: 'nav.search-everything',
        title: 'Search Everything / Jump to Workspace',
        subtitle: 'Quickly jump across workspaces, tabs, and recent sessions',
        category: 'Navigation',
        actionId: 'worktree.palette',
        keywords: ['search', 'everything', 'jump', 'worktree', 'workspace', 'buscar'],
        run: closeThen(() => toggleWorktreeJumpPalette())
      },
      {
        id: 'nav.quick-open',
        title: 'Go to File',
        subtitle: 'Open a file in the active workspace',
        category: 'Navigation',
        actionId: 'worktree.quickOpen',
        keywords: ['file', 'open', 'quick open', 'go to', 'arquivo'],
        run: closeThen(() => {
          openQuickOpenForActiveWorktree()
        })
      },
      {
        id: 'nav.toggle-left-sidebar',
        title: 'Toggle Left Sidebar',
        subtitle: 'Show or hide the projects and worktrees sidebar',
        category: 'Navigation',
        actionId: 'sidebar.left.toggle',
        keywords: ['sidebar', 'left', 'projects', 'worktrees', 'toggle', 'barra lateral'],
        run: closeThen(() => useAppStore.getState().toggleSidebar())
      },
      {
        id: 'nav.toggle-right-sidebar',
        title: 'Toggle Right Sidebar',
        subtitle: 'Show or hide the explorer, search, and git panel',
        category: 'Navigation',
        actionId: 'sidebar.right.toggle',
        keywords: ['sidebar', 'right', 'inspector', 'panel', 'toggle'],
        run: closeThen(() => useAppStore.getState().toggleRightSidebar())
      },
      {
        id: 'nav.show-explorer',
        title: 'Show File Explorer',
        subtitle: 'Open the file tree in the right sidebar',
        category: 'Navigation',
        actionId: 'sidebar.explorer.toggle',
        keywords: ['explorer', 'files', 'tree', 'arquivos'],
        run: closeThen(() => {
          const store = useAppStore.getState()
          store.setRightSidebarTab('explorer')
          store.setRightSidebarOpen(true)
        })
      },
      {
        id: 'nav.show-search',
        title: 'Search in Files',
        subtitle: 'Find text across the active workspace',
        category: 'Navigation',
        actionId: 'sidebar.search.toggle',
        keywords: ['search', 'find', 'grep', 'files', 'pesquisar'],
        run: closeThen(() => {
          const store = useAppStore.getState()
          store.setRightSidebarTab('search')
          store.setRightSidebarOpen(true)
        })
      },
      {
        id: 'nav.show-source-control',
        title: 'Show Source Control (Git)',
        subtitle: 'Inspect changed files, diffs, and commits',
        category: 'Navigation',
        actionId: 'sidebar.sourceControl.toggle',
        keywords: ['git', 'source control', 'diff', 'changes', 'commit'],
        run: closeThen(() => {
          const store = useAppStore.getState()
          store.setRightSidebarTab('source-control')
          store.setRightSidebarOpen(true)
        })
      },
      {
        id: 'nav.show-checks',
        title: 'Show CI Checks',
        subtitle: 'Inspect pull request and branch checks',
        category: 'Navigation',
        actionId: 'sidebar.checks.toggle',
        keywords: ['checks', 'ci', 'pipeline', 'status'],
        run: closeThen(() => {
          const store = useAppStore.getState()
          store.setRightSidebarTab('checks')
          store.setRightSidebarOpen(true)
        })
      },
      {
        id: 'nav.show-ports',
        title: 'Show Listening Ports',
        subtitle: 'View active dev servers and local ports',
        category: 'Navigation',
        actionId: 'sidebar.ports.toggle',
        keywords: ['ports', 'servers', 'localhost', 'dev'],
        run: closeThen(() => {
          const store = useAppStore.getState()
          store.setRightSidebarTab('ports')
          store.setRightSidebarOpen(true)
        })
      },
      {
        id: 'nav.toggle-floating-terminal',
        title: 'Toggle Floating Terminal',
        subtitle: 'Show or hide the floating workspace terminal overlay',
        category: 'Navigation',
        actionId: 'floatingTerminal.toggle',
        keywords: ['floating', 'terminal', 'overlay', 'shell'],
        run: closeThen(() => toggleFloatingTerminalFromCommand())
      },
      {
        id: 'nav.quick-commands',
        title: 'Toggle Quick Commands Menu',
        subtitle: 'Run saved terminal quick commands',
        category: 'Navigation',
        actionId: 'tab.openQuickCommandsMenu',
        keywords: ['quick', 'commands', 'scripts', 'terminal'],
        run: closeThen(() => toggleQuickCommandsMenuFromCommand())
      },
      {
        id: 'nav.toggle-dashboard',
        title: 'Toggle Agent Dashboard',
        subtitle: 'View active agent runs, gates, and sessions',
        category: 'Navigation',
        actionId: 'dashboard.toggle',
        keywords: ['agent', 'dashboard', 'kanban', 'runs'],
        run: closeThen(() => toggleAgentDashboardFromCommand())
      },
      {
        id: 'nav.open-tasks',
        title: 'Open Tasks',
        subtitle: 'View Linear and GitHub tasks',
        category: 'Navigation',
        actionId: 'view.tasks',
        keywords: ['tasks', 'linear', 'issues', 'tarefas'],
        run: closeThen(() => useAppStore.getState().openTaskPage())
      },
      {
        id: 'nav.history-back',
        title: 'Workspace History: Back',
        subtitle: 'Return to the previous workspace',
        category: 'Navigation',
        actionId: 'worktree.history.back',
        keywords: ['history', 'back', 'previous', 'voltar'],
        run: closeThen(() => useAppStore.getState().goBackWorktree())
      },
      {
        id: 'nav.history-forward',
        title: 'Workspace History: Forward',
        subtitle: 'Move forward in workspace history',
        category: 'Navigation',
        actionId: 'worktree.history.forward',
        keywords: ['history', 'forward', 'next', 'avancar'],
        run: closeThen(() => useAppStore.getState().goForwardWorktree())
      },
      {
        id: 'nav.prev-worktree',
        title: 'Switch to Previous Worktree',
        subtitle: 'Select the worktree above in the sidebar',
        category: 'Navigation',
        actionId: 'worktree.navigateUp',
        keywords: ['previous', 'worktree', 'workspace', 'up'],
        run: closeThen(() => {
          navigateWorktreeRelative('up')
        })
      },
      {
        id: 'nav.next-worktree',
        title: 'Switch to Next Worktree',
        subtitle: 'Select the worktree below in the sidebar',
        category: 'Navigation',
        actionId: 'worktree.navigateDown',
        keywords: ['next', 'worktree', 'workspace', 'down'],
        run: closeThen(() => {
          navigateWorktreeRelative('down')
        })
      },
      {
        id: 'ws.create',
        title: 'Create New Worktree / Workspace',
        subtitle: 'Start an isolated Git worktree or workspace',
        category: 'Workspace',
        actionId: 'workspace.create',
        keywords: ['create', 'new', 'worktree', 'workspace', 'branch', 'criar'],
        run: closeThen(() => createNewWorkspaceFromCommand())
      },
      {
        id: 'ws.add-repo',
        title: 'Add Local Repository / Project',
        subtitle: 'Register a Git repository or folder in Harpia Studio',
        category: 'Workspace',
        keywords: ['add', 'repo', 'repository', 'project', 'folder', 'adicionar', 'projeto'],
        run: closeThen(() => useAppStore.getState().openModal('add-repo'))
      },
      {
        id: 'ws.cleanup',
        title: 'Open Workspace Cleanup',
        subtitle: 'Clean up merged or unused worktrees',
        category: 'Workspace',
        keywords: ['cleanup', 'clean', 'prune', 'delete', 'worktrees', 'limpar'],
        run: closeThen(() => useAppStore.getState().openModal('workspace-cleanup'))
      },
      {
        id: 'settings.quick-setup',
        title: 'Settings: Quick Setup',
        subtitle: 'Default AI agent, workspace, and git workflow',
        category: 'Settings',
        keywords: ['settings', 'quick', 'setup', 'onboarding'],
        run: closeThen(() => openSettingsPane('quick-setup'))
      },
      {
        id: 'settings.secrets-vault',
        title: 'Settings: Secrets & Vault',
        subtitle: 'CLI Vault profiles, Sealed Secrets, API keys, and OS Shield',
        category: 'Settings',
        keywords: ['settings', 'secrets', 'vault', 'api keys', 'shield'],
        run: closeThen(() => openSettingsPane('api-keys'))
      },
      {
        id: 'settings.ai-memory',
        title: 'Settings: AI Memory',
        subtitle: 'Persistent cross-session project wiki and handoffs',
        category: 'Settings',
        keywords: ['settings', 'memory', 'wiki', 'handoff'],
        run: closeThen(() => openSettingsPane('ai-memory'))
      },
      {
        id: 'settings.global-rules',
        title: 'Settings: Global Rules',
        subtitle: 'Shared rules synced across coding agents',
        category: 'Settings',
        keywords: ['settings', 'rules', 'global', 'agents'],
        run: closeThen(() => openSettingsPane('global-rules'))
      },
      {
        id: 'settings.orchestration',
        title: 'Settings: Orchestration',
        subtitle: 'Multi-agent handoffs, phases, and parallel worktrees',
        category: 'Settings',
        keywords: ['settings', 'orchestration', 'agents', 'parallel'],
        run: closeThen(() => openSettingsPane('orchestration'))
      },
      {
        id: 'settings.mcp-plugins',
        title: 'Settings: MCP & Plugins',
        subtitle: 'Manage plugins and external MCP servers',
        category: 'Settings',
        keywords: ['settings', 'mcp', 'plugins', 'extensions'],
        run: closeThen(() => openSettingsPane('mcp-plugins'))
      },
      {
        id: 'settings.harpia-cli',
        title: 'Settings: Harpia CLI',
        subtitle: 'Headless CLI and native MCP setup',
        category: 'Settings',
        keywords: ['settings', 'cli', 'harpia', 'terminal'],
        run: closeThen(() => openSettingsPane('harpia-cli'))
      },
      {
        id: 'settings.agents',
        title: 'Settings: AI & Agents',
        subtitle: 'Default coding agents, accounts, and voice input',
        category: 'Settings',
        keywords: ['settings', 'agents', 'claude', 'codex', 'gemini', 'accounts'],
        run: closeThen(() => openSettingsPane('agents'))
      }
    ]

    const visibleWorktrees = getVisibleWorktreeShortcutTargets()
    const worktreeEntries: CommandPaletteEntry[] = visibleWorktrees.slice(0, 20).map((target) => {
      const isCurrent = target.id === activeWorktreeId
      const displayName = target.displayName || target.branch || target.id
      return {
        id: `ws.jump:${target.id}`,
        title: `Switch to ${displayName}`,
        subtitle: `${target.branch ? `${target.branch}` : 'Workspace'}${isCurrent ? ' · active' : ''}`,
        category: 'Workspace',
        keywords: ['workspace', 'worktree', 'switch', displayName, target.branch ?? ''],
        run: closeThen(() => {
          activateAndRevealWorkspace(target.id, {
            navigationIntent: 'user-open',
            showWorkspaceList: true,
            ...(target.executionHostId ? { executionHostId: target.executionHostId } : {})
          })
        })
      }
    })

    return [...coreCommands, ...worktreeEntries]
  }, [open, closeModal, theme, statusBarVisible, activeWorktreeId])

  const filtered = useMemo(
    () => filterCommandPaletteEntries(allEntries, query, recentIds),
    [allEntries, query, recentIds]
  )

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0
  const activeOptionId = filtered[safeIndex] ? `harpia-command-opt-${safeIndex}` : undefined

  useEffect(() => {
    if (!open) return
    optionRefs.current[safeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [open, safeIndex])

  if (!open) {
    return null
  }

  const executeEntry = (entry: CommandPaletteEntry) => {
    recordRecentCommandId(entry.id)
    entry.run()
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeModal()
      return
    }
    if (event.key === 'ArrowDown' || (event.ctrlKey && event.key.toLowerCase() === 'n')) {
      event.preventDefault()
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filtered.length)
      }
      return
    }
    if (event.key === 'ArrowUp' || (event.ctrlKey && event.key.toLowerCase() === 'p')) {
      event.preventDefault()
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length)
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const target = filtered[safeIndex]
      if (target) {
        executeEntry(target)
      }
    }
  }

  const commandPaletteShortcut = formatActionShortcut('app.commandPalette')

  return createPortal(
    <div
      data-command-palette-backdrop=""
      className="fixed inset-0 z-[80] flex items-start justify-center bg-black/55 px-4 pt-[9vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          closeModal()
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        onKeyDown={handleKeyDown}
        className="w-full max-w-[min(800px,calc(100vw-3rem))] overflow-hidden rounded-xl border border-border/90 bg-popover text-popover-foreground shadow-2xl"
      >
        <div className="flex items-center gap-3 border-b border-border px-4 py-3">
          <Command aria-hidden="true" className="size-4 shrink-0 text-harpia-rust-ink" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="harpia-command-listbox"
            aria-activedescendant={activeOptionId}
            aria-label="Type a command"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Type a command… (e.g. Restart Interface, Keyboard Shortcuts, Theme)"
            className="w-full bg-transparent text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {commandPaletteShortcut ? (
            <kbd className="hidden shrink-0 rounded border border-border bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-block">
              {commandPaletteShortcut}
            </kbd>
          ) : null}
          <button
            type="button"
            aria-label="Close command palette"
            onClick={closeModal}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>

        <div
          id="harpia-command-listbox"
          role="listbox"
          aria-label="Commands"
          className="max-h-[min(620px,68vh)] overflow-y-auto p-2"
        >
          {filtered.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-muted-foreground">
              No matching commands for &ldquo;{query.trim()}&rdquo;.
            </div>
          ) : (
            filtered.map((entry, idx) => {
              const Icon = ICON_BY_COMMAND_ID[entry.id] ?? GitBranch
              const isSelected = idx === safeIndex
              const shortcut = formatActionShortcut(entry.actionId) ?? entry.hint ?? null
              return (
                <button
                  key={entry.id}
                  id={`harpia-command-opt-${idx}`}
                  ref={(el) => {
                    optionRefs.current[idx] = el
                  }}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeEntry(entry)}
                  className={cn(
                    'flex w-full items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 text-left transition-colors duration-100',
                    isSelected
                      ? 'bg-harpia-rust-soft text-foreground ring-1 ring-harpia-rust-ring'
                      : 'text-foreground hover:bg-muted/70'
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      aria-hidden="true"
                      className={cn(
                        'size-4 shrink-0',
                        isSelected ? 'text-harpia-rust-ink' : 'text-muted-foreground'
                      )}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium leading-snug">
                        {entry.title}
                      </div>
                      {entry.subtitle ? (
                        <div className="truncate text-[11px] text-muted-foreground">
                          {entry.subtitle}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className={cn(
                        'rounded border px-1.5 py-0.5 text-[10px] font-medium',
                        CATEGORY_BADGE_CLASS[entry.category]
                      )}
                    >
                      {entry.category}
                    </span>
                    {shortcut ? (
                      <kbd className="rounded border border-border bg-background/90 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground shadow-[0_1px_0_rgba(0,0,0,0.2)]">
                        {shortcut}
                      </kbd>
                    ) : null}
                  </div>
                </button>
              )
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border bg-muted/30 px-3.5 py-1.5 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border bg-background px-1 py-0.2 font-mono text-[10px]">
                ↑↓
              </kbd>
              Navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border bg-background px-1 py-0.2 font-mono text-[10px]">
                ↵
              </kbd>
              Run
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border bg-background px-1 py-0.2 font-mono text-[10px]">
                Esc
              </kbd>
              Close
            </span>
          </div>
          <span className="tabular-nums">{filtered.length} commands</span>
        </div>
      </div>
    </div>,
    document.body
  )
}
