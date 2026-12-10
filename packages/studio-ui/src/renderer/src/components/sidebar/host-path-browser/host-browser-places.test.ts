import { describe, expect, it } from 'vitest'
import {
  basenameOfPath,
  buildDeepFolderMatches,
  buildQuickPlaces,
  formatShortHostPath,
  scoreFolderName
} from './host-browser-places'
import type { BrowseResult } from './use-remote-file-browser-listing'

describe('host-browser-places', () => {
  it('ranks exact, prefix, word-boundary, substring, and fuzzy folder matches in order', () => {
    const exact = scoreFolderName('harpia', 'harpia')
    const prefix = scoreFolderName('harpia-demo-plugins', 'harpia')
    const word = scoreFolderName('my-harpia-app', 'harpia')
    const sub = scoreFolderName('superharpia', 'harpia')
    const fuzzy = scoreFolderName('h-a-r-p-i-a', 'harpia')
    const miss = scoreFolderName('orca', 'harpia')

    expect(exact).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(word)
    expect(word).toBeGreaterThan(sub)
    expect(sub).toBeGreaterThan(fuzzy)
    expect(fuzzy).toBeGreaterThan(0)
    expect(miss).toBe(0)
  })

  it('shortens home paths and extracts basenames for POSIX and Windows paths', () => {
    expect(formatShortHostPath('/home/jpster', '/home/jpster', 'posix')).toBe('~')
    expect(formatShortHostPath('/home/jpster/repos/harpia', '/home/jpster', 'posix')).toBe(
      '~/repos/harpia'
    )
    expect(formatShortHostPath('/opt/tools', '/home/jpster', 'posix')).toBe('/opt/tools')
    expect(basenameOfPath('/home/jpster/repos/harpia', 'posix')).toBe('harpia')
    expect(basenameOfPath('/', 'posix')).toBe('/')

    expect(formatShortHostPath('C:\\Users\\dev\\repos\\harpia', 'C:\\Users\\dev', 'win32')).toBe(
      '~\\repos\\harpia'
    )
    expect(basenameOfPath('C:\\Users\\dev\\repos', 'win32')).toBe('repos')
    expect(basenameOfPath('C:\\', 'win32')).toBe('C:\\')
  })

  it('builds deduplicated quick places ordered Home -> dev roots -> OS folders -> pinned -> recent -> root', () => {
    const homeListing: BrowseResult = {
      resolvedPath: '/home/jpster',
      pathFlavor: 'posix',
      entries: [
        { name: '.config', isDirectory: true },
        { name: 'Desktop', isDirectory: true },
        { name: 'Downloads', isDirectory: true },
        { name: 'repos', isDirectory: true },
        { name: 'notes.txt', isDirectory: false }
      ]
    }

    const places = buildQuickPlaces({
      homePath: '/home/jpster',
      homeListing,
      existingProjectPaths: ['/home/jpster/repos/harpia', '/srv/apps/billing'],
      pinnedPaths: ['/home/jpster/repos/bidchex-repos'],
      recentPaths: ['/home/jpster/repos', '/opt/custom'],
      pathFlavor: 'posix'
    })

    expect(places.map((p) => [p.kind, p.path])).toEqual([
      ['home', '/home/jpster'],
      ['dev', '/home/jpster/repos'],
      ['system', '/home/jpster/Desktop'],
      ['system', '/home/jpster/Downloads'],
      ['pinned', '/home/jpster/repos/bidchex-repos'],
      ['recent', '/srv/apps'],
      ['recent', '/opt/custom'],
      ['root', '/']
    ])
  })

  it('searches across indexed roots, excludes files and hidden dirs by default, and flags existing projects', () => {
    const indexedRoots = new Map<string, BrowseResult>([
      [
        '/home/jpster',
        {
          resolvedPath: '/home/jpster',
          pathFlavor: 'posix',
          entries: [
            { name: '.harpia-cache', isDirectory: true },
            { name: 'repos', isDirectory: true },
            { name: 'harpia.log', isDirectory: false }
          ]
        }
      ],
      [
        '/home/jpster/repos',
        {
          resolvedPath: '/home/jpster/repos',
          pathFlavor: 'posix',
          entries: [
            { name: 'harpia', isDirectory: true },
            { name: 'harpia-demo-plugins', isDirectory: true },
            { name: 'orca', isDirectory: true }
          ]
        }
      ]
    ])

    const visibleOnly = buildDeepFolderMatches({
      query: 'harpia',
      indexedRoots,
      resolvedPath: '/home/jpster',
      homePath: '/home/jpster',
      effectiveShowHidden: false,
      existingProjectSet: new Set(['/home/jpster/repos/harpia'])
    })

    expect(visibleOnly.map((m) => m.fullPath)).toEqual([
      '/home/jpster/repos/harpia',
      '/home/jpster/repos/harpia-demo-plugins'
    ])
    expect(visibleOnly[0]?.isExistingProject).toBe(true)
    expect(visibleOnly[0]?.parentLabel).toBe('~/repos')

    const withHidden = buildDeepFolderMatches({
      query: '.harpia',
      indexedRoots,
      resolvedPath: '/home/jpster',
      homePath: '/home/jpster',
      effectiveShowHidden: true,
      existingProjectSet: new Set()
    })
    expect(withHidden.map((m) => m.fullPath)).toEqual(['/home/jpster/.harpia-cache'])
  })
})
