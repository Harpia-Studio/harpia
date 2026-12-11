import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isSettingsNavigationTarget } from '../navigation/settings-navigation-types'
import {
  HANDLED_SETTINGS_DETAIL_SECTION_IDS,
  hasSettingsDetailSection
} from './SettingsDetailSections'
import {
  HARPIA_FEATURE_HUBS,
  HARPIA_MVP_FEATURES,
  HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS,
  SETTINGS_HUB_DEFINITIONS,
  getAvailableSectionsForHub,
  isSettingsSectionVisibleInMvp,
  resolveHubIdForSection
} from './settings-hubs'
import type { SettingsNavSection } from '../navigation/settings-navigation-types'
import {
  buildAgentFeatureSkillInstallCommand,
  resolveHarpiaSkillsGitRef
} from '../../../lib/skills/installation/agent-feature-install-commands'
import { createCliApi } from '../../../web/preload-api/host-capabilities/web-cli-api'
import {
  getThirdPartyLicensesText,
  loadThirdPartyLicensesText,
  setThirdPartyLicensesText
} from '../general/third-party-licenses-store'

describe('Settings hubs, detail sections, command palette, and renderer hygiene', () => {
  it('handles every section ID declared across all settings hubs in SettingsDetailSections and nav targets', () => {
    const allHubs = [...SETTINGS_HUB_DEFINITIONS, ...HARPIA_FEATURE_HUBS]
    const detailSrc = readFileSync(resolve(__dirname, './SettingsDetailSections.tsx'), 'utf8')
    const unhandledInMap: string[] = []
    const unhandledInSwitch: string[] = []
    const invalidNavTargets: string[] = []

    for (const hub of allHubs) {
      for (const sectionId of hub.sectionIds) {
        if (!hasSettingsDetailSection(sectionId)) {
          unhandledInMap.push(`${hub.id}:${sectionId}`)
        }
        if (!detailSrc.includes(`case '${sectionId}':`)) {
          unhandledInSwitch.push(`${hub.id}:${sectionId}`)
        }
        if (!isSettingsNavigationTarget({ pane: sectionId, repoId: null })) {
          invalidNavTargets.push(`${hub.id}:${sectionId}`)
        }
      }
    }

    expect(unhandledInMap).toEqual([])
    expect(unhandledInSwitch).toEqual([])
    expect(invalidNavTargets).toEqual([])
    expect(HANDLED_SETTINGS_DETAIL_SECTION_IDS).toContain('managed-sudo')
  })

  it('validates every openSettingsPane target invoked by CommandPaletteModal', () => {
    const paletteSrc = readFileSync(
      resolve(__dirname, '../../command-palette/CommandPaletteModal.tsx'),
      'utf8'
    )
    const panes = Array.from(
      paletteSrc.matchAll(/openSettingsPane\(['"]([^'"]+)['"]\)/g),
      (match) => match[1]
    )
    expect(panes.length).toBeGreaterThanOrEqual(8)

    for (const pane of panes) {
      expect(isSettingsNavigationTarget({ pane, repoId: null })).toBe(true)
      expect(resolveHubIdForSection(pane)).not.toBeNull()
    }
  })

  it('passes envSecretRefs as an object map (never an array) for mcp.server.add calls', () => {
    for (const relPath of ['../plugins/McpPluginsHubPage.tsx', './QuickSetupInlineCards.tsx']) {
      const src = readFileSync(resolve(__dirname, relPath), 'utf8')
      expect(src).not.toMatch(/envSecretRefs\s*:\s*\[/)
    }
  })

  it('contains no personal default names in Hub settings or Team Collab UI', () => {
    for (const relPath of [
      '../harpia-hub/HarpiaHubSettingsPane.tsx',
      '../../right-sidebar/team-collab/TeamCollabPanel.tsx',
      '../../right-sidebar/team-collab/HarpiaHubModal.tsx'
    ]) {
      const src = readFileSync(resolve(__dirname, relPath), 'utf8')
      expect(src).not.toMatch(/\b(joao|kermit)\b/i)
    }
  })

  it('P-FORK-01: hides dead Orca-only settings sections behind HARPIA_MVP_FEATURES while keeping real Harpia sections', () => {
    expect(HARPIA_MVP_FEATURES.wakatime).toBe(true)
    for (const [feature, enabled] of Object.entries(HARPIA_MVP_FEATURES)) {
      if (feature !== 'wakatime') {
        expect(enabled).toBe(false)
      }
    }

    for (const hiddenId of [
      'orca-account',
      'mobile',
      'relay',
      'vm',
      'paired-servers',
      'servers',
      'bots',
      'shared-links',
      'wsl-move',
      'bot-sample'
    ]) {
      expect(isSettingsSectionVisibleInMvp(hiddenId)).toBe(false)
    }

    for (const expectedHidden of ['orca-account', 'mobile', 'servers', 'bots']) {
      expect(HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS.has(expectedHidden)).toBe(true)
    }
    expect(HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS.has('wakatime')).toBe(false)
    expect(HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS.has('hour-tracking')).toBe(false)

    const fakeSections = ['ssh', 'servers', 'mobile', 'orca-account', 'automations', 'hour-tracking'].map(
      (id) =>
        ({
          id,
          title: id,
          description: '',
          icon: (() => null) as unknown as SettingsNavSection['icon'],
          searchEntries: [],
          group: 'remote'
        }) satisfies SettingsNavSection
    )

    expect(getAvailableSectionsForHub('remote-mobile', fakeSections).map((s) => s.id)).toEqual([
      'ssh'
    ])
    expect(
      getAvailableSectionsForHub('automation-sharing', fakeSections).map((s) => s.id)
    ).toEqual(['automations', 'hour-tracking'])

    for (const liveId of [
      'ssh',
      'agents',
      'general',
      'harpia-hub',
      'agent-policy',
      'api-keys',
      'managed-sudo',
      'wakatime',
      'hour-tracking'
    ]) {
      expect(isSettingsSectionVisibleInMvp(liveId)).toBe(true)
    }
  })

  it('P-FORK-02: removes Orca branding from Mobile settings, GitHub Star link, skill install commands, and web CLI API', async () => {
    const mobileSrc = readFileSync(resolve(__dirname, '../mobile/MobileSettingsPane.tsx'), 'utf8')
    expect(mobileSrc).not.toContain('orca.dev')
    expect(mobileSrc).not.toContain('orca-ide')
    expect(mobileSrc).toContain('https://getharpia.dev')

    const supportSrc = readFileSync(
      resolve(__dirname, '../general/GeneralSupportSection.tsx'),
      'utf8'
    )
    expect(supportSrc).not.toContain('stablyai/orca')
    expect(supportSrc).toContain('https://github.com/Harpia-Studio/harpia')

    expect(resolveHarpiaSkillsGitRef('harpia-prod')).toBe('main')
    expect(resolveHarpiaSkillsGitRef('harpia-preview')).toBe('main')
    expect(resolveHarpiaSkillsGitRef('fix-branch@abc1234')).toBe('main')
    expect(resolveHarpiaSkillsGitRef('')).toBe('main')
    expect(resolveHarpiaSkillsGitRef('deadbeef1234')).toBe('deadbeef1234')

    const cmd = buildAgentFeatureSkillInstallCommand(['orchestration'], 'harpia-prod')
    expect(cmd).toContain('https://github.com/Harpia-Studio/harpia/tree/main')
    expect(cmd).not.toContain('stablyai/orca')
    expect(cmd).not.toContain('harpia-prod')

    const cliApi = createCliApi()
    const status = await cliApi.getInstallStatus()
    expect(status.commandName).toBe('harpia')
  })

  it('P-REL-03: wires thirdPartyLicensesText and bundles legal resources in tauri.prod.conf.json', async () => {
    setThirdPartyLicensesText('Custom Notice Text')
    expect(getThirdPartyLicensesText()).toBe('Custom Notice Text')

    setThirdPartyLicensesText(null)
    expect(getThirdPartyLicensesText()).toBeNull()

    const loaded = await loadThirdPartyLicensesText()
    expect(loaded).toContain('option-ext')
    expect(loaded).toContain('Copyright (c) 2026 Lovecast Inc.')

    const rootSrc = readFileSync(resolve(__dirname, '../../../../../bridge/StudioAppRoot.tsx'), 'utf8')
    expect(rootSrc).toContain('setThirdPartyLicensesText(thirdPartyLicensesText)')

    const prodConf = JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../../../../../../apps/desktop/src-tauri/tauri.prod.conf.json'),
        'utf8'
      )
    ) as { bundle?: { resources?: string[] } }
    expect(prodConf.bundle?.resources).toEqual([
      'LICENSE.txt',
      'NOTICE.txt',
      'THIRD_PARTY_LICENSES.txt'
    ])
  })
})
