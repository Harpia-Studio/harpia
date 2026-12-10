import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_RAIL_DESTINATION_IDS,
  selectRailPageHidesWorkspaceList,
  selectWorkspaceListOpen
} from '@/components/app-rail/app-rail-layout'
import { canShowRightSidebarForView } from '@/components/right-sidebar/visibility/right-sidebar-visibility'
import {
  getDistinctVariantOptions,
  withInteractiveVariantBridge
} from '@/store/collab/ui-explore-parser'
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

    const hubPageSrc = readFileSync(resolve(__dirname, './HarpiaHubPage.tsx'), 'utf8')
    expect(hubPageSrc).toContain('<TeamTopicComposer topic={activeTopic} members={members} />')
    expect(hubPageSrc).toContain('topicTitle={activeTopic.title}')
    expect(hubPageSrc).not.toContain('<TeamTopicComposer topicId=')
  })

  it('hides duplicate or single-variant header pills and preserves distinct multi-variant options', () => {
    expect(
      getDistinctVariantOptions([
        { id: 'a', label: 'Looks great', variantIndex: 1 },
        { id: 'b', label: 'Needs changes', variantIndex: 1 }
      ])
    ).toEqual([])

    expect(
      getDistinctVariantOptions([
        { id: 'a', label: 'Approve', variantIndex: null },
        { id: 'b', label: 'Revise', variantIndex: null }
      ])
    ).toEqual([])

    const multi = getDistinctVariantOptions([
      { id: 'v1', label: 'Dense', variantIndex: 1 },
      { id: 'v2', label: 'Split', variantIndex: 2 },
      { id: 'v3', label: 'Minimal', variantIndex: 3 }
    ])
    expect(multi.map((o) => o.variantIndex)).toEqual([1, 2, 3])
  })

  it('wires early error trap and bridge token into sandboxed preview documents', () => {
    const html =
      '<!DOCTYPE html><html><head><title>T</title></head><body><script>window.__ok = true;</script></body></html>'
    const bridged = withInteractiveVariantBridge(html, null, 'abc123')
    expect(bridged).toContain('window.__HARPIA_BRIDGE_TOKEN__')
    expect(bridged).toContain('harpia:artifact-error')
    expect(bridged).toContain('harpia:inspect-rect')
  })

  it('supports private Design Workbench draft lifecycle (create, annotate, view, share, delete)', () => {
    const collab = useTeamCollabStore.getState()
    expect(typeof collab.loadDrafts).toBe('function')
    expect(typeof collab.createDraft).toBe('function')
    expect(typeof collab.updateDraftAnnotations).toBe('function')
    expect(typeof collab.markDraftShared).toBe('function')
    expect(typeof collab.deleteDraft).toBe('function')
    expect(typeof collab.openDraftViewer).toBe('function')

    collab.applyDraftEvent({
      id: 'sd_test_1',
      groupKey: 'mobile-packages',
      roundNumber: 1,
      title: 'Mobile Packages',
      kind: 'ui-explore',
      html: '<html data-harpia-artifact="ui-explore"><body>R1</body></html>',
      imageDataUrl: null,
      sourcePath: null,
      linkedSessionId: 'sess-1',
      manifestJson: null,
      annotations: [],
      sharedTopicId: null,
      sharedMessageId: null,
      createdAtMs: 100,
      updatedAtMs: 100
    })

    collab.openDraftViewer('sd_test_1', 1)
    expect(useTeamCollabStore.getState().viewerState).toEqual({
      mode: 'draft',
      draftId: 'sd_test_1',
      initialVariant: 1
    })

    collab.applyDraftEvent({
      id: 'sd_test_2',
      groupKey: 'mobile-packages',
      roundNumber: 2,
      title: 'Mobile Packages',
      kind: 'ui-explore',
      html: '<html data-harpia-artifact="ui-explore"><body>R2</body></html>',
      imageDataUrl: null,
      sourcePath: null,
      linkedSessionId: 'sess-1',
      manifestJson: null,
      annotations: [],
      sharedTopicId: null,
      sharedMessageId: null,
      createdAtMs: 200,
      updatedAtMs: 200
    })

    expect(
      useTeamCollabStore
        .getState()
        .drafts.filter((d) => d.groupKey === 'mobile-packages')
        .map((d) => d.roundNumber)
    ).toEqual([2, 1])

    collab.applyDraftEvent({ deletedId: 'sd_test_1' })
    expect(useTeamCollabStore.getState().viewerState).toBeNull()
    collab.applyDraftEvent({ deletedId: 'sd_test_2' })
  })
})
