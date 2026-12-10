import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_RAIL_DESTINATION_IDS,
  selectRailPageHidesWorkspaceList,
  selectWorkspaceListOpen
} from '@/components/app-rail/app-rail-layout'
import { canShowRightSidebarForView } from '@/components/right-sidebar/visibility/right-sidebar-visibility'
import { useTeamCollabStore } from '@/store/collab/team-collab-store'
import { useHarpiaHubStore } from '@/store/hub/harpia-hub-store'

describe('Harpia Hub full-page navigation & store contracts', () => {
  it('collapses the workspace list and suppresses the right sidebar when Harpia Hub is active', () => {
    expect(canShowRightSidebarForView('harpia-hub')).toBe(false)
    expect(APP_RAIL_DESTINATION_IDS).toContain('harpia-hub')

    const railEnabled = { experimentalAppRail: true, appRailAutoHide: false }
    expect(
      selectRailPageHidesWorkspaceList({ activeView: 'harpia-hub', settings: railEnabled })
    ).toBe(true)
    expect(
      selectWorkspaceListOpen({
        activeView: 'harpia-hub',
        sidebarOpen: true,
        settings: railEnabled
      })
    ).toBe(false)
  })

  it('exposes every store method invoked by HarpiaHubPage and TeamCollabPanel without stale transport.rpc calls', () => {
    const collab = useTeamCollabStore.getState()
    expect(typeof collab.hydrate).toBe('function')
    expect(typeof collab.selectTopic).toBe('function')
    expect(typeof collab.loadMessages).toBe('function')
    expect(typeof collab.createTopic).toBe('function')
    expect(typeof collab.updateTopic).toBe('function')
    expect(typeof collab.deleteTopic).toBe('function')
    expect(typeof collab.upsertMember).toBe('function')
    expect(typeof collab.openArtifactViewer).toBe('function')
    expect(typeof collab.hydrated).toBe('boolean')

    const hub = useHarpiaHubStore.getState()
    expect(typeof hub.initialize).toBe('function')
    expect(typeof hub.openModal).toBe('function')
    expect(typeof hub.connectWithInvite).toBe('function')
    expect(typeof hub.startLocalHost).toBe('function')

    for (const relPath of [
      './HarpiaHubPage.tsx',
      '../right-sidebar/team-collab/TeamCollabPanel.tsx',
      '../settings/design-studio/DesignStudioSettingsPane.tsx'
    ]) {
      const src = readFileSync(resolve(__dirname, relPath), 'utf8')
      expect(src).not.toContain('transport.rpc(')
      expect(src).not.toContain('transport.rpc<')
      expect(src).not.toContain('useTeamCollabStore((s) => s.initialize)')
      expect(src).not.toContain('useTeamCollabStore((s) => s.refreshTopics)')
    }
  })
})
