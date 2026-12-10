import type { KeybindingActionId } from '../../../../shared/keybindings/types'

export type CommandPaletteCategory = 'System' | 'Navigation' | 'Workspace' | 'Settings'

export type CommandPaletteEntry = {
  id: string
  title: string
  subtitle?: string
  category: CommandPaletteCategory
  keywords: readonly string[]
  actionId?: KeybindingActionId
  /** Optional static hint when no keybinding actionId is attached. */
  hint?: string
  run: () => void
}

const RECENT_STORAGE_KEY = 'harpia.commandPalette.recent.v1'
const MAX_RECENT_IDS = 8

export function readRecentCommandIds(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').slice(0, MAX_RECENT_IDS)
      : []
  } catch {
    return []
  }
}

export function recordRecentCommandId(id: string): string[] {
  const next = [id, ...readRecentCommandIds().filter((item) => item !== id)].slice(
    0,
    MAX_RECENT_IDS
  )
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota or private-mode errors.
  }
  return next
}

/**
 * Computes a relevance score for a command palette entry against a normalized query.
 * Returns -1 when the entry does not match all whitespace-separated query tokens.
 */
export function scoreCommandPaletteEntry(entry: CommandPaletteEntry, rawQuery: string): number {
  const query = rawQuery.trim().toLowerCase()
  if (!query) {
    return 0
  }

  const title = entry.title.toLowerCase()
  const subtitle = (entry.subtitle ?? '').toLowerCase()
  const category = entry.category.toLowerCase()
  const keywords = entry.keywords.map((k) => k.toLowerCase())
  const haystack = `${title} ${subtitle} ${category} ${keywords.join(' ')}`

  const tokens = query.split(/\s+/).filter(Boolean)
  for (const token of tokens) {
    if (!haystack.includes(token)) {
      return -1
    }
  }

  let score = 10
  if (title === query) score += 200
  else if (title.startsWith(query)) score += 120
  else if (title.includes(query)) score += 80

  if (keywords.some((k) => k === query)) score += 90
  else if (keywords.some((k) => k.startsWith(query))) score += 50

  if (subtitle.includes(query)) score += 25
  if (category.includes(query)) score += 10

  // Prefer tighter title matches for multi-word queries.
  for (const token of tokens) {
    if (title.includes(token)) score += 15
    else if (keywords.some((k) => k.includes(token))) score += 8
  }

  return score
}

export function filterCommandPaletteEntries(
  entries: readonly CommandPaletteEntry[],
  query: string,
  recentIds: readonly string[] = []
): CommandPaletteEntry[] {
  const trimmed = query.trim()
  if (!trimmed) {
    if (recentIds.length === 0) {
      return [...entries]
    }
    const recentRank = new Map(recentIds.map((id, index) => [id, index] as const))
    return [...entries].sort((a, b) => {
      const ra = recentRank.get(a.id)
      const rb = recentRank.get(b.id)
      if (ra !== undefined && rb !== undefined) return ra - rb
      if (ra !== undefined) return -1
      if (rb !== undefined) return 1
      return 0
    })
  }

  const scored: Array<{ entry: CommandPaletteEntry; score: number; index: number }> = []
  entries.forEach((entry, index) => {
    const score = scoreCommandPaletteEntry(entry, trimmed)
    if (score >= 0) {
      scored.push({ entry, score, index })
    }
  })

  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.map((item) => item.entry)
}
