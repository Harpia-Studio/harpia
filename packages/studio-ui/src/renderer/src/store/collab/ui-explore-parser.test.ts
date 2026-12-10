import { describe, expect, it, vi } from 'vitest'
import type { HarpiaTransport } from '@harpia/protocol'
import {
  detectStudioArtifactKind,
  extractUiExploreVariants,
  formatDesignFeedbackPrompt,
  getCachedStagedPreviewUrl,
  stagePreviewHtmlCached,
  withInteractiveVariantBridge
} from './ui-explore-parser'

describe('studio artifact parser and feedback prompts', () => {
  it('detects native DB diff, DB ERD, UI Explore, and UI Show HTML markers', () => {
    expect(
      detectStudioArtifactKind('<html data-harpia-artifact="db-diagram" data-db-mode="diff">')
    ).toBe('db-diff')
    expect(
      detectStudioArtifactKind('<html data-harpia-artifact="db-diagram" data-db-mode="new">')
    ).toBe('db-diagram')
    expect(detectStudioArtifactKind('<html data-harpia-artifact="ui-explore">')).toBe('ui-explore')
    expect(detectStudioArtifactKind('<html data-harpia-artifact="ui-show">')).toBe('ui-show')
    expect(detectStudioArtifactKind('<html><body>Plain</body></html>')).toBe('generic')
  })

  it('extracts variant labels and injects table/column-aware spatial bridge', () => {
    const html = `<!DOCTYPE html><html><body>
      <button data-variant="1">Dense Ops</button>
      <button data-variant="2">Split Focus</button>
    </body></html>`
    const variants = extractUiExploreVariants(html)
    expect(variants.map((v) => v.label)).toEqual(['Dense Ops', 'Split Focus'])

    const bridged = withInteractiveVariantBridge(html, 2, 'abc123def')
    expect(bridged).toContain('var TOKEN="abc123def"')
    expect(bridged).toContain("closest('[data-column]')")
    expect(bridged).toContain("'table:'+dt+'.'+dc")
  })

  it('formats DB diagram revise vs implement AI prompts with spatial table annotations', () => {
    const baseArgs = {
      topicTitle: 'Billing Schema v2',
      artifactTitle: 'billing-diff.html',
      artifactKind: 'db' as const,
      decision: null,
      annotations: [
        {
          id: 'ann-1',
          topicId: 'top-1',
          messageId: 'msg-1',
          attachmentId: 'att-1',
          number: 1,
          kind: 'region' as const,
          variantIndex: 1,
          variantLabel: 'Diff Overlay',
          viewportPreset: 'desktop',
          x: 0.25,
          y: 0.4,
          width: 0.18,
          height: 0.12,
          domSelector: 'table:invoices.status',
          elementTag: 'div',
          elementText: 'status varchar(32)',
          comment: 'Add index on org_id and default status to pending',
          authorMemberId: 'kermit',
          authorName: 'Kermit',
          status: 'open' as const,
          resolvedByName: null,
          resolvedAtMs: null,
          createdAtMs: 1,
          updatedAtMs: 1
        }
      ]
    }

    const revisePrompt = formatDesignFeedbackPrompt({ ...baseArgs, mode: 'revise' })
    expect(revisePrompt).toContain('[Harpia Collab Database Schema Feedback')
    expect(revisePrompt).toContain('table:invoices.status')
    expect(revisePrompt).toContain('harpia_studio_db_diagram')
    expect(revisePrompt).toContain('do not write final DB migrations yet')

    const implPrompt = formatDesignFeedbackPrompt({ ...baseArgs, mode: 'implement' })
    expect(implPrompt).toContain('approved database schema changes')
    expect(implPrompt).toContain('safe database migrations')
  })

  it('deduplicates and caches staged preview URLs and bridges large HTML without full-doc lowercasing', async () => {
    const padding = '<div>package-row</div>'.repeat(12_000)
    const bigHtml = `<!DOCTYPE html><html data-harpia-artifact="ui-show"><head><title>Big</title></head><body>${padding}</body></html>`
    expect(detectStudioArtifactKind(bigHtml)).toBe('ui-show')

    const bridged = withInteractiveVariantBridge(bigHtml, null, 'tok12345')
    expect(bridged.indexOf('window.__HARPIA_BRIDGE_TOKEN__')).toBeGreaterThan(0)
    expect(bridged.indexOf('window.__HARPIA_BRIDGE_TOKEN__')).toBeLessThan(200)
    expect(bridged.lastIndexOf('harpia:inspect-rect')).toBeGreaterThan(bigHtml.length)

    const callMock = vi.fn().mockResolvedValue({
      token: 'abc',
      url: 'http://127.0.0.1:4201/studio/preview/abc'
    })
    const transport = { call: callMock } as unknown as HarpiaTransport

    const [url1, url2] = await Promise.all([
      stagePreviewHtmlCached(transport, bridged),
      stagePreviewHtmlCached(transport, bridged)
    ])
    expect(url1).toBe('http://127.0.0.1:4201/studio/preview/abc')
    expect(url2).toBe(url1)
    expect(callMock).toHaveBeenCalledTimes(1)
    expect(getCachedStagedPreviewUrl(bridged)).toBe(url1)
  })
})
