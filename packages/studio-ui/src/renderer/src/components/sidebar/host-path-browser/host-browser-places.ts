import {
  joinHostBrowsePath,
  parentHostBrowsePath,
  splitBrowsePath
} from '../../../../../shared/file-access/host-browse-paths'
import type { FilesystemPathFlavor } from '../../../../../shared/file-access/filesystem-path-flavor'
import type { DirEntry } from './remote-file-browser-entry-actions'
import type { BrowseResult } from './use-remote-file-browser-listing'

export type QuickPlaceKind = 'home' | 'dev' | 'pinned' | 'system' | 'recent' | 'root'

export type QuickPlace = {
  id: string
  label: string
  path: string
  subtitle?: string
  kind: QuickPlaceKind
}

export type FolderMatch = {
  name: string
  fullPath: string
  parentPath: string
  parentLabel: string
  isHidden: boolean
  isExistingProject: boolean
  score: number
  isCurrentDir: boolean
}

export const DEV_DIR_NAMES = [
  'repos',
  'projects',
  'code',
  'dev',
  'src',
  'work',
  'workspace',
  'workspaces',
  'github',
  'git'
] as const

const SYSTEM_DIR_NAMES = ['Desktop', 'Documents', 'Downloads'] as const

const RECENT_STORAGE_KEY = 'harpia.hostBrowser.recentPaths.v1'
const PINNED_STORAGE_KEY = 'harpia.hostBrowser.pinnedPaths.v1'
const MAX_RECENT_PATHS = 6
const MAX_PINNED_PATHS = 8

export function readRecentHostPaths(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, MAX_RECENT_PATHS)
  } catch {
    return []
  }
}

export function recordRecentHostPath(path: string): string[] {
  const normalized = path.trim()
  if (!normalized) return readRecentHostPaths()
  const next = [normalized, ...readRecentHostPaths().filter((p) => p !== normalized)].slice(
    0,
    MAX_RECENT_PATHS
  )
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // ignore storage failures in restricted contexts
  }
  return next
}

export function readPinnedHostPaths(): string[] {
  try {
    const raw = window.localStorage.getItem(PINNED_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, MAX_PINNED_PATHS)
  } catch {
    return []
  }
}

export function writePinnedHostPaths(paths: string[]): void {
  try {
    window.localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(paths.slice(0, MAX_PINNED_PATHS)))
  } catch {
    // ignore storage failures in restricted contexts
  }
}

export function basenameOfPath(fullPath: string, flavor: FilesystemPathFlavor = 'posix'): string {
  const parts = splitBrowsePath(fullPath, flavor)
  if (parts.segments.length > 0) {
    return parts.segments[parts.segments.length - 1]
  }
  if (parts.kind === 'drive') {
    return parts.driveRoot
  }
  return '/'
}

export function formatShortHostPath(
  fullPath: string,
  homePath: string | null,
  flavor: FilesystemPathFlavor = 'posix'
): string {
  if (!fullPath) return ''
  if (homePath && homePath !== '/') {
    if (fullPath === homePath) return '~'
    const sep = flavor === 'win32' ? '\\' : '/'
    const prefix = homePath.endsWith(sep) ? homePath : `${homePath}${sep}`
    if (fullPath.startsWith(prefix)) {
      return `~${sep}${fullPath.slice(prefix.length)}`
    }
  }
  return fullPath
}

export function scoreFolderName(name: string, query: string): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1
  const lower = name.toLowerCase()
  if (lower === q) return 1000
  if (lower.startsWith(q)) return 800 - (lower.length - q.length)
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const wordIdx = lower.search(new RegExp(`[-_./\\s]${escaped}`))
  if (wordIdx !== -1) return 600 - wordIdx
  const subIdx = lower.indexOf(q)
  if (subIdx !== -1) return 450 - subIdx
  // Fuzzy subsequence match
  let qi = 0
  let gaps = 0
  let lastMatch = -1
  for (let i = 0; i < lower.length && qi < q.length; i++) {
    if (lower[i] === q[qi]) {
      if (lastMatch !== -1 && i - lastMatch > 1) {
        gaps += i - lastMatch - 1
      }
      lastMatch = i
      qi++
    }
  }
  if (qi === q.length) {
    return Math.max(100, 280 - gaps * 8 - lower.length)
  }
  return 0
}

export function buildQuickPlaces({
  homePath,
  homeListing,
  existingProjectPaths,
  pinnedPaths,
  recentPaths,
  pathFlavor
}: {
  homePath: string | null
  homeListing: BrowseResult | null
  existingProjectPaths: readonly string[]
  pinnedPaths: readonly string[]
  recentPaths: readonly string[]
  pathFlavor: FilesystemPathFlavor
}): QuickPlace[] {
  const out: QuickPlace[] = []
  const seen = new Set<string>()
  const addPlace = (place: QuickPlace) => {
    if (!place.path || seen.has(place.path)) return
    seen.add(place.path)
    out.push(place)
  }

  if (homePath) {
    addPlace({ id: 'home', label: 'Home', path: homePath, subtitle: '~', kind: 'home' })
  }

  if (homeListing) {
    for (const entry of homeListing.entries) {
      if (!entry.isDirectory) continue
      if ((DEV_DIR_NAMES as readonly string[]).includes(entry.name.toLowerCase())) {
        const full = joinHostBrowsePath(homeListing.resolvedPath, entry.name, homeListing.pathFlavor)
        addPlace({
          id: `dev-${entry.name}`,
          label: entry.name,
          path: full,
          subtitle: `~/${entry.name}`,
          kind: 'dev'
        })
      }
    }
    for (const sysName of SYSTEM_DIR_NAMES) {
      const match = homeListing.entries.find(
        (e) => e.isDirectory && e.name.toLowerCase() === sysName.toLowerCase()
      )
      if (match) {
        const full = joinHostBrowsePath(homeListing.resolvedPath, match.name, homeListing.pathFlavor)
        addPlace({
          id: `sys-${match.name}`,
          label: match.name,
          path: full,
          subtitle: `~/${match.name}`,
          kind: 'system'
        })
      }
    }
  }

  for (const pinned of pinnedPaths) {
    addPlace({
      id: `pinned-${pinned}`,
      label: basenameOfPath(pinned, pathFlavor),
      path: pinned,
      subtitle: formatShortHostPath(pinned, homePath, pathFlavor),
      kind: 'pinned'
    })
  }

  for (const repoPath of existingProjectPaths) {
    const parent = parentHostBrowsePath(repoPath, pathFlavor)
    if (parent && parent !== '/' && parent !== homePath) {
      addPlace({
        id: `proj-parent-${parent}`,
        label: basenameOfPath(parent, pathFlavor),
        path: parent,
        subtitle: formatShortHostPath(parent, homePath, pathFlavor),
        kind: 'recent'
      })
    }
  }

  for (const recent of recentPaths) {
    addPlace({
      id: `recent-${recent}`,
      label: basenameOfPath(recent, pathFlavor),
      path: recent,
      subtitle: formatShortHostPath(recent, homePath, pathFlavor),
      kind: 'recent'
    })
  }

  addPlace({ id: 'root', label: 'Filesystem', path: '/', subtitle: '/', kind: 'root' })
  return out
}

export function buildDeepFolderMatches({
  query,
  indexedRoots,
  resolvedPath,
  homePath,
  effectiveShowHidden,
  existingProjectSet
}: {
  query: string
  indexedRoots: ReadonlyMap<string, BrowseResult>
  resolvedPath: string
  homePath: string | null
  effectiveShowHidden: boolean
  existingProjectSet: ReadonlySet<string>
}): FolderMatch[] {
  const trimmed = query.trim()
  if (!trimmed) return []
  const results: FolderMatch[] = []
  const seen = new Set<string>()

  for (const [rootPath, listing] of indexedRoots.entries()) {
    const isCurrentDir = rootPath === resolvedPath
    const parentLabel = formatShortHostPath(rootPath, homePath, listing.pathFlavor)
    const isDevRoot = (DEV_DIR_NAMES as readonly string[]).includes(
      basenameOfPath(rootPath, listing.pathFlavor).toLowerCase()
    )

    for (const entry of listing.entries) {
      if (!entry.isDirectory) continue
      const isHidden = entry.name.startsWith('.')
      if (isHidden && !effectiveShowHidden) continue
      const score = scoreFolderName(entry.name, trimmed)
      if (score <= 0) continue
      const fullPath = joinHostBrowsePath(rootPath, entry.name, listing.pathFlavor)
      if (seen.has(fullPath)) continue
      seen.add(fullPath)
      const boost = (isCurrentDir ? 40 : 0) + (isDevRoot ? 30 : 0) - (isHidden ? 60 : 0)
      results.push({
        name: entry.name,
        fullPath,
        parentPath: rootPath,
        parentLabel,
        isHidden,
        isExistingProject: existingProjectSet.has(fullPath),
        score: score + boost,
        isCurrentDir
      })
    }
  }

  return results.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, 30)
}

export function isHiddenEntry(entry: DirEntry): boolean {
  return entry.name.startsWith('.')
}
