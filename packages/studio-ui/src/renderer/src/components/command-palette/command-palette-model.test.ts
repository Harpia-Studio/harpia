import { describe, expect, it } from 'vitest'
import {
  filterCommandPaletteEntries,
  scoreCommandPaletteEntry,
  type CommandPaletteEntry
} from './command-palette-model'
import { DEFINITIONS_BY_ID } from '../../../../shared/keybindings/definitions'
import { findKeybindingConflicts } from '../../../../shared/keybindings/formatting'
import {
  getHubById,
  resolveHubIdForSection,
  SETTINGS_HUB_DEFINITIONS
} from '../settings/redesign/settings-hubs'

const SAMPLE_ENTRIES: CommandPaletteEntry[] = [
  {
    id: 'sys.restart-interface',
    title: 'Restart Interface',
    subtitle: 'Reload Harpia Studio UI through the boot loading screen',
    category: 'System',
    actionId: 'app.restartInterface',
    keywords: ['restart', 'reload', 'interface', 'recarregar', 'splash'],
    run: () => {}
  },
  {
    id: 'sys.open-shortcuts',
    title: 'Open Keyboard Shortcuts',
    subtitle: 'View, search, and customize all Harpia Studio hotkeys',
    category: 'System',
    actionId: 'app.shortcuts',
    keywords: ['shortcuts', 'keybindings', 'hotkeys', 'atalhos'],
    run: () => {}
  },
  {
    id: 'sys.toggle-theme',
    title: 'Switch to Light Theme',
    subtitle: 'Toggle between dark and light interface themes',
    category: 'System',
    actionId: 'app.toggleTheme',
    keywords: ['theme', 'dark', 'light', 'tema'],
    run: () => {}
  }
]

describe('command-palette-model', () => {
  it('matches "restart interface" and Portuguese aliases with top relevance', () => {
    const enResults = filterCommandPaletteEntries(SAMPLE_ENTRIES, 'restart interface')
    expect(enResults.map((e) => e.id)).toEqual(['sys.restart-interface'])

    const ptResults = filterCommandPaletteEntries(SAMPLE_ENTRIES, 'recarregar')
    expect(ptResults.map((e) => e.id)).toEqual(['sys.restart-interface'])

    const atalhosResults = filterCommandPaletteEntries(SAMPLE_ENTRIES, 'atalhos')
    expect(atalhosResults.map((e) => e.id)).toEqual(['sys.open-shortcuts'])
  })

  it('requires all whitespace-separated tokens to match and rejects non-matches', () => {
    expect(scoreCommandPaletteEntry(SAMPLE_ENTRIES[0], 'restart splash')).toBeGreaterThan(0)
    expect(scoreCommandPaletteEntry(SAMPLE_ENTRIES[0], 'restart nonexistent')).toBe(-1)
  })

  it('boosts recently executed commands when query is empty', () => {
    const ordered = filterCommandPaletteEntries(SAMPLE_ENTRIES, '', ['sys.toggle-theme'])
    expect(ordered[0].id).toBe('sys.toggle-theme')
  })
})

describe('keybinding catalog & shortcuts hub', () => {
  it('registers command palette, shortcuts, restart interface, and theme actions cleanly', () => {
    expect(DEFINITIONS_BY_ID.get('app.commandPalette')?.defaultBindings.linux).toContain(
      'Mod+Shift+R'
    )
    expect(DEFINITIONS_BY_ID.get('app.shortcuts')?.defaultBindings.linux).toEqual(['Mod+Slash'])
    expect(DEFINITIONS_BY_ID.get('app.settings')?.defaultBindings.linux).toEqual(['Mod+Comma'])
    expect(DEFINITIONS_BY_ID.get('app.toggleTheme')?.defaultBindings.linux).toEqual(['Mod+Shift+L'])
    expect(DEFINITIONS_BY_ID.get('app.restartInterface')).toBeDefined()
  })

  it('has zero default global conflicts for new shortcuts across darwin, linux, and win32', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const conflicts = findKeybindingConflicts(platform, {}, {
        relevantActionIds: [
          'app.commandPalette',
          'app.settings',
          'app.shortcuts',
          'app.restartInterface',
          'app.toggleTheme',
          'app.forceReload'
        ]
      })
      expect(conflicts).toEqual([])
    }
  })

  it('exposes Keyboard Shortcuts as a dedicated top-level Settings hub', () => {
    expect(resolveHubIdForSection('shortcuts')).toBe('shortcuts')
    expect(resolveHubIdForSection('keybindings')).toBe('shortcuts')
    const hub = getHubById('shortcuts')
    expect(hub.id).toBe('shortcuts')
    expect(hub.sectionIds).toEqual(['shortcuts'])
    const interfaceHub = SETTINGS_HUB_DEFINITIONS.find((h) => h.id === 'interface-chat')
    expect(interfaceHub?.sectionIds).not.toContain('shortcuts')
  })
})
