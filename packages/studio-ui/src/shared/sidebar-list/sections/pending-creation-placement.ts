import type { ProjectGroup } from '../../project/groups/project-group-types'
import type { PendingCreationRef, WorktreeGroupBy } from '../row-types'

export type PendingCreationPlacement = {
  /** Creates shown atop their project's section. */
  byRepo: ReadonlyMap<string, PendingCreationRef[]>
  /** Multi-repo creates shown atop their project group, so a hidden member project never gets a section. */
  byProjectGroup: ReadonlyMap<string, PendingCreationRef[]>
}

const EMPTY: ReadonlyMap<string, PendingCreationRef[]> = new Map()
const NO_PENDING: PendingCreationPlacement = { byRepo: EMPTY, byProjectGroup: EMPTY }

function add(map: Map<string, PendingCreationRef[]>, key: string, creation: PendingCreationRef) {
  const list = map.get(key)
  if (list) {
    list.push(creation)
  } else {
    map.set(key, [creation])
  }
}

/** A group create falls back to its first project's section when its group renders no header. */
export function placePendingCreations(
  pendingCreations: readonly PendingCreationRef[],
  projectGroups: readonly ProjectGroup[],
  groupBy: WorktreeGroupBy
): PendingCreationPlacement {
  if (pendingCreations.length === 0) {
    return NO_PENDING
  }
  const groupHeaders =
    groupBy === 'repo' ? new Set(projectGroups.map((group) => group.id)) : new Set<string>()
  const byRepo = new Map<string, PendingCreationRef[]>()
  const byProjectGroup = new Map<string, PendingCreationRef[]>()
  for (const creation of pendingCreations) {
    if (creation.projectGroupId !== undefined && groupHeaders.has(creation.projectGroupId)) {
      add(byProjectGroup, creation.projectGroupId, creation)
    } else {
      add(byRepo, creation.repoId, creation)
    }
  }
  return { byRepo, byProjectGroup }
}
