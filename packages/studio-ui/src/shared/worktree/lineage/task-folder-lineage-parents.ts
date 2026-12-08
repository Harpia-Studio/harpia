import { normalizeRuntimePathForComparison } from '../../file-access/cross-platform-path'
import type { Worktree } from '../types'

export type TaskFolderLineageRow = Partial<
  Pick<Worktree, 'hostId' | 'path' | 'isArchived' | 'isMainWorktree' | 'taskFolderRoot'>
>

function normalizedHostKey(hostId: string | undefined): string {
  return hostId ?? 'local'
}

/**
 * Infers parent edges for Git worktrees living inside a Multi-Repo Project TaskFolder root on the
 * same host, so both Orca-created and externally added worktrees nest under the TaskFolder card.
 */
export function resolveTaskFolderLineageParents<Row extends TaskFolderLineageRow>(
  rowsByHostIdentity: ReadonlyMap<string, Row>
): Map<string, Row> {
  const parentsByHost = new Map<string, { normalizedRoot: string; row: Row }[]>()
  for (const row of rowsByHostIdentity.values()) {
    if (row.isArchived || !row.taskFolderRoot?.trim()) {
      continue
    }
    const normalizedRoot = normalizeRuntimePathForComparison(row.taskFolderRoot)
    if (!normalizedRoot) {
      continue
    }
    const hostKey = normalizedHostKey(row.hostId)
    const list = parentsByHost.get(hostKey)
    const entry = { normalizedRoot, row }
    if (list) {
      list.push(entry)
    } else {
      parentsByHost.set(hostKey, [entry])
    }
  }
  if (parentsByHost.size === 0) {
    return new Map()
  }
  // Prefer the deepest TaskFolder root if two roots ever overlap.
  for (const list of parentsByHost.values()) {
    if (list.length > 1) {
      list.sort((left, right) => right.normalizedRoot.length - left.normalizedRoot.length)
    }
  }

  const parentByIdentity = new Map<string, Row>()
  for (const [identity, row] of rowsByHostIdentity) {
    if (row.isArchived || row.isMainWorktree || !row.path?.trim()) {
      continue
    }
    const candidates = parentsByHost.get(normalizedHostKey(row.hostId))
    if (!candidates) {
      continue
    }
    const normalizedPath = normalizeRuntimePathForComparison(row.path)
    for (const candidate of candidates) {
      if (candidate.row === row) {
        continue
      }
      const prefix = candidate.normalizedRoot.endsWith('/')
        ? candidate.normalizedRoot
        : `${candidate.normalizedRoot}/`
      if (normalizedPath.startsWith(prefix)) {
        parentByIdentity.set(identity, candidate.row)
        break
      }
    }
  }
  return parentByIdentity
}

export function findContainingTaskFolderRow<Row extends TaskFolderLineageRow>(
  child: Partial<Pick<Worktree, 'hostId' | 'path' | 'isArchived' | 'isMainWorktree'>>,
  candidates: Iterable<Row>
): Row | undefined {
  if (child.isArchived || child.isMainWorktree || !child.path?.trim()) {
    return undefined
  }
  const childHost = normalizedHostKey(child.hostId)
  const normalizedPath = normalizeRuntimePathForComparison(child.path)
  let best: Row | undefined
  let bestLength = -1
  for (const candidate of candidates) {
    if (
      Object.is(candidate, child) ||
      candidate.isArchived ||
      !candidate.taskFolderRoot?.trim() ||
      normalizedHostKey(candidate.hostId) !== childHost
    ) {
      continue
    }
    const normalizedRoot = normalizeRuntimePathForComparison(candidate.taskFolderRoot)
    const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
    if (normalizedPath.startsWith(prefix) && normalizedRoot.length > bestLength) {
      best = candidate
      bestLength = normalizedRoot.length
    }
  }
  return best
}
