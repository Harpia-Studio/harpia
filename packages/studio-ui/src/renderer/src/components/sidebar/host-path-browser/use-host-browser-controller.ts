import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  joinHostBrowsePath,
  parentHostBrowsePath
} from '../../../../../shared/file-access/host-browse-paths'
import type { FilesystemPathFlavor } from '../../../../../shared/file-access/filesystem-path-flavor'
import {
  isPathMode,
  isRemoteFileBrowserFilterQueryTooLarge,
  parsePathInput,
  resolveSegmentStep,
  type DirEntry
} from './remote-file-browser-entry-actions'
import type { BrowseResult, FetchListing } from './use-remote-file-browser-listing'
import {
  buildDeepFolderMatches,
  buildQuickPlaces,
  DEV_DIR_NAMES,
  formatShortHostPath,
  isHiddenEntry,
  readPinnedHostPaths,
  readRecentHostPaths,
  recordRecentHostPath,
  writePinnedHostPaths,
  type FolderMatch,
  type QuickPlace
} from './host-browser-places'

export type HostPathPreview = {
  resolvedPath: string
  dirs: DirEntry[]
  trailingFilter: string
  loading: boolean
  error: string | null
}

export type HostBrowserController = {
  resolvedPath: string
  homePath: string | null
  pathFlavor: FilesystemPathFlavor
  loading: boolean
  error: string | null
  query: string
  setQuery: (value: string) => void
  showHidden: boolean
  toggleShowHidden: () => void
  visibleDirs: DirEntry[]
  hiddenDirCount: number
  places: QuickPlace[]
  deepMatches: FolderMatch[]
  isQueryPathMode: boolean
  pathPreview: HostPathPreview | null
  canGoUp: boolean
  canGoBack: boolean
  canGoForward: boolean
  navigate: (dirPath: string) => void
  goUp: () => void
  goBack: () => void
  goForward: () => void
  goHome: () => void
  selectFolder: (dirPath: string) => void
  onCancel: () => void
  formatShortPath: (path: string) => string
  existingProjectSet: ReadonlySet<string>
  isPinned: (dirPath: string) => boolean
  togglePinPath: (dirPath: string) => void
}

const PATH_DEBOUNCE_MS = 160

export function useHostBrowserController({
  fetchListing,
  homePathRef,
  initialPath = '~',
  existingProjectPaths,
  onSelect,
  onCancel
}: {
  fetchListing: FetchListing
  homePathRef: React.RefObject<string | null>
  initialPath?: string
  existingProjectPaths: readonly string[]
  onSelect: (path: string) => void
  onCancel: () => void
}): HostBrowserController {
  const [resolvedPath, setResolvedPath] = useState('')
  const [homePath, setHomePath] = useState<string | null>(homePathRef.current)
  const [pathFlavor, setPathFlavor] = useState<FilesystemPathFlavor>('posix')
  const [rawEntries, setRawEntries] = useState<DirEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [homeListing, setHomeListing] = useState<BrowseResult | null>(null)
  const [indexedRoots, setIndexedRoots] = useState<Map<string, BrowseResult>>(() => new Map())
  const [recentPaths, setRecentPaths] = useState<string[]>(() => readRecentHostPaths())
  const [pinnedPaths, setPinnedPaths] = useState<string[]>(() => readPinnedHostPaths())
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(-1)
  const [pathPreview, setPathPreview] = useState<HostPathPreview | null>(null)

  const genRef = useRef(0)
  const previewGenRef = useRef(0)
  const historyRef = useRef<{ items: string[]; index: number }>({ items: [], index: -1 })

  const existingProjectSet = useMemo(() => new Set(existingProjectPaths), [existingProjectPaths])
  const pinnedSet = useMemo(() => new Set(pinnedPaths), [pinnedPaths])

  const loadDirectory = useCallback(
    async (dirPath: string, pushHistory = true) => {
      const gen = ++genRef.current
      setLoading(true)
      setError(null)
      try {
        const res = await fetchListing(dirPath)
        if (gen !== genRef.current) return
        setResolvedPath(res.resolvedPath)
        setRawEntries(res.entries)
        setPathFlavor(res.pathFlavor)
        if (dirPath === '~') {
          homePathRef.current = res.resolvedPath
          setHomePath(res.resolvedPath)
          setHomeListing(res)
        }
        setIndexedRoots((prev) => {
          if (prev.get(res.resolvedPath) === res) return prev
          const next = new Map(prev)
          next.set(res.resolvedPath, res)
          return next
        })
        if (pushHistory) {
          const cur = historyRef.current
          if (cur.items[cur.index] !== res.resolvedPath) {
            const sliced = cur.items.slice(0, cur.index + 1)
            sliced.push(res.resolvedPath)
            const nextIndex = sliced.length - 1
            historyRef.current = { items: sliced, index: nextIndex }
            setHistory(sliced)
            setHistoryIndex(nextIndex)
          }
        }
      } catch (err) {
        if (gen !== genRef.current) return
        setError(err instanceof Error ? err.message : String(err))
        setRawEntries([])
      } finally {
        if (gen === genRef.current) {
          setLoading(false)
        }
      }
    },
    [fetchListing, homePathRef]
  )

  useEffect(() => {
    let cancelled = false
    void loadDirectory(initialPath, true)
    if (initialPath !== '~') {
      void fetchListing('~')
        .then((res) => {
          if (cancelled) return
          homePathRef.current = res.resolvedPath
          setHomePath(res.resolvedPath)
          setHomeListing(res)
          setIndexedRoots((prev) => {
            const next = new Map(prev)
            next.set(res.resolvedPath, res)
            return next
          })
        })
        .catch(() => {
          // best effort
        })
    }
    return () => {
      cancelled = true
      genRef.current++
      previewGenRef.current++
    }
  }, [fetchListing, homePathRef, initialPath, loadDirectory])

  // Prefetch existing dev roots inside ~ (e.g. ~/repos, ~/projects) for instant cross-folder search
  useEffect(() => {
    if (!homeListing) return
    let cancelled = false
    const devCandidates = homeListing.entries.filter(
      (entry) =>
        entry.isDirectory && (DEV_DIR_NAMES as readonly string[]).includes(entry.name.toLowerCase())
    )
    if (devCandidates.length === 0) return

    void Promise.all(
      devCandidates.slice(0, 4).map(async (entry) => {
        const full = joinHostBrowsePath(homeListing.resolvedPath, entry.name, homeListing.pathFlavor)
        try {
          const sub = await fetchListing(full)
          if (cancelled) return null
          return [sub.resolvedPath, sub] as const
        } catch {
          return null
        }
      })
    ).then((results) => {
      if (cancelled) return
      const valid = results.filter((item): item is readonly [string, BrowseResult] => item !== null)
      if (valid.length === 0) return
      setIndexedRoots((prev) => {
        const next = new Map(prev)
        for (const [k, v] of valid) {
          next.set(k, v)
        }
        return next
      })
    })

    return () => {
      cancelled = true
    }
  }, [fetchListing, homeListing])

  const isQueryPathMode = useMemo(
    () => !isRemoteFileBrowserFilterQueryTooLarge(query) && isPathMode(query, pathFlavor),
    [pathFlavor, query]
  )

  useEffect(() => {
    if (!isQueryPathMode) {
      previewGenRef.current++
      setPathPreview(null)
      return
    }
    const parsed = parsePathInput(query, pathFlavor)
    if (parsed.mode !== 'path') {
      setPathPreview(null)
      return
    }
    if (parsed.invalid) {
      setPathPreview({
        resolvedPath,
        dirs: [],
        trailingFilter: '',
        loading: false,
        error: parsed.invalid
      })
      return
    }

    const gen = ++previewGenRef.current
    const timer = window.setTimeout(async () => {
      setPathPreview((prev) => ({
        resolvedPath: prev?.resolvedPath ?? resolvedPath,
        dirs: prev?.dirs ?? [],
        trailingFilter: parsed.trailingFilter,
        loading: true,
        error: null
      }))
      try {
        let basePath = resolvedPath
        if (parsed.base === 'root') basePath = '/'
        else if (parsed.base === 'drive') basePath = parsed.driveRoot ?? '/'
        else if (parsed.base === 'home') {
          basePath = homePath ?? (await fetchListing('~')).resolvedPath
        }

        let current = basePath
        for (const seg of parsed.committedSegments) {
          if (seg === '.') continue
          if (seg === '..') {
            current = parentHostBrowsePath(current, pathFlavor)
            continue
          }
          const stepListing = await fetchListing(current)
          if (gen !== previewGenRef.current) return
          const outcome = resolveSegmentStep(seg, current, stepListing.entries)
          if (outcome.type === 'error') {
            setPathPreview({
              resolvedPath: current,
              dirs: [],
              trailingFilter: '',
              loading: false,
              error: outcome.message
            })
            return
          }
          if (outcome.type === 'descend') {
            current = joinHostBrowsePath(current, outcome.name, stepListing.pathFlavor)
          }
        }

        const listing = await fetchListing(current)
        if (gen !== previewGenRef.current) return
        const dirs = listing.entries.filter((e) => e.isDirectory)
        const tf = parsed.trailingFilter.trim().toLowerCase()
        const matchedDirs = tf
          ? dirs.filter((d) => d.name.toLowerCase().includes(tf))
          : dirs.filter((d) => showHidden || !isHiddenEntry(d))
        setPathPreview({
          resolvedPath: listing.resolvedPath,
          dirs: matchedDirs,
          trailingFilter: parsed.trailingFilter,
          loading: false,
          error: null
        })
      } catch (err) {
        if (gen !== previewGenRef.current) return
        setPathPreview({
          resolvedPath,
          dirs: [],
          trailingFilter: parsed.trailingFilter,
          loading: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }, PATH_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
    }
  }, [fetchListing, homePath, isQueryPathMode, pathFlavor, query, resolvedPath, showHidden])

  const navigate = useCallback(
    (dirPath: string) => {
      setQuery('')
      setPathPreview(null)
      void loadDirectory(dirPath, true)
    },
    [loadDirectory]
  )

  const canGoUp = Boolean(
    resolvedPath &&
      resolvedPath !== '/' &&
      parentHostBrowsePath(resolvedPath, pathFlavor) !== resolvedPath
  )
  const canGoBack = historyIndex > 0
  const canGoForward = historyIndex >= 0 && historyIndex < history.length - 1

  const goUp = useCallback(() => {
    if (!canGoUp) return
    navigate(parentHostBrowsePath(resolvedPath, pathFlavor))
  }, [canGoUp, navigate, pathFlavor, resolvedPath])

  const goBack = useCallback(() => {
    if (!canGoBack) return
    const nextIdx = historyIndex - 1
    const target = history[nextIdx]
    if (!target) return
    historyRef.current = { items: history, index: nextIdx }
    setHistoryIndex(nextIdx)
    setQuery('')
    setPathPreview(null)
    void loadDirectory(target, false)
  }, [canGoBack, history, historyIndex, loadDirectory])

  const goForward = useCallback(() => {
    if (!canGoForward) return
    const nextIdx = historyIndex + 1
    const target = history[nextIdx]
    if (!target) return
    historyRef.current = { items: history, index: nextIdx }
    setHistoryIndex(nextIdx)
    setQuery('')
    setPathPreview(null)
    void loadDirectory(target, false)
  }, [canGoForward, history, historyIndex, loadDirectory])

  const goHome = useCallback(() => {
    navigate('~')
  }, [navigate])

  const selectFolder = useCallback(
    (dirPath: string) => {
      if (!dirPath) return
      setRecentPaths(recordRecentHostPath(dirPath))
      onSelect(dirPath)
    },
    [onSelect]
  )

  const toggleShowHidden = useCallback(() => {
    setShowHidden((v) => !v)
  }, [])

  const isPinned = useCallback((dirPath: string) => pinnedSet.has(dirPath), [pinnedSet])

  const togglePinPath = useCallback((dirPath: string) => {
    if (!dirPath) return
    setPinnedPaths((prev) => {
      const next = prev.includes(dirPath)
        ? prev.filter((p) => p !== dirPath)
        : [dirPath, ...prev].slice(0, 8)
      writePinnedHostPaths(next)
      return next
    })
  }, [])

  const formatShortPath = useCallback(
    (p: string) => formatShortHostPath(p, homePath, pathFlavor),
    [homePath, pathFlavor]
  )

  const allDirs = useMemo(() => rawEntries.filter((e) => e.isDirectory), [rawEntries])
  const hiddenDirCount = useMemo(() => allDirs.filter(isHiddenEntry).length, [allDirs])
  const effectiveShowHidden = showHidden || query.trimStart().startsWith('.')

  const visibleDirs = useMemo(
    () => (effectiveShowHidden ? allDirs : allDirs.filter((d) => !isHiddenEntry(d))),
    [allDirs, effectiveShowHidden]
  )

  const places = useMemo(
    () =>
      buildQuickPlaces({
        homePath,
        homeListing,
        existingProjectPaths,
        pinnedPaths,
        recentPaths,
        pathFlavor
      }),
    [existingProjectPaths, homeListing, homePath, pathFlavor, pinnedPaths, recentPaths]
  )

  const deepMatches = useMemo(() => {
    if (!query.trim() || isQueryPathMode || isRemoteFileBrowserFilterQueryTooLarge(query)) {
      return []
    }
    return buildDeepFolderMatches({
      query,
      indexedRoots,
      resolvedPath,
      homePath,
      effectiveShowHidden,
      existingProjectSet
    })
  }, [effectiveShowHidden, existingProjectSet, homePath, indexedRoots, isQueryPathMode, query, resolvedPath])

  return {
    resolvedPath,
    homePath,
    pathFlavor,
    loading,
    error,
    query,
    setQuery,
    showHidden,
    toggleShowHidden,
    visibleDirs,
    hiddenDirCount,
    places,
    deepMatches,
    isQueryPathMode,
    pathPreview,
    canGoUp,
    canGoBack,
    canGoForward,
    navigate,
    goUp,
    goBack,
    goForward,
    goHome,
    selectFolder,
    onCancel,
    formatShortPath,
    existingProjectSet,
    isPinned,
    togglePinPath
  }
}
