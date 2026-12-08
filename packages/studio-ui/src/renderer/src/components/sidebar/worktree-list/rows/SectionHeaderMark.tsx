import React from 'react'
import { cn } from '@/lib/class-names'
import { RepoIconGlyph } from '@/components/repo/repo-icon'
import { RepoMark } from '@/components/repo/RepoMark'
import { hasProjectGroupMark, projectGroupMarkRepo } from '@/components/repo/project-group-mark'
import type { GroupHeaderRow } from '../../../../../../shared/sidebar-list/row-types'

/** The header's leading mark: the project's mark, a project group's own mark, or the header glyph. */
export function SectionHeaderMark({
  row,
  repoHeaderColor,
  glyph: Glyph,
  tone
}: {
  row: GroupHeaderRow
  repoHeaderColor: string | undefined
  glyph: React.ComponentType<{ className?: string }>
  tone: string
}): React.JSX.Element {
  const group =
    !row.repo && row.projectGroup && 'createdFrom' in row.projectGroup ? row.projectGroup : null
  return (
    <div
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-[4px]',
        repoHeaderColor ? 'text-muted-foreground' : tone
      )}
    >
      {row.repo && repoHeaderColor ? (
        // Same resolved mark as the workspace cards, so auto colors and clash boxes match.
        <RepoMark repo={row.repo} size="md" />
      ) : row.repo ? (
        <RepoIconGlyph repoIcon={row.repo.repoIcon} className="size-4" iconClassName="size-3.5" />
      ) : group && hasProjectGroupMark(group) ? (
        <RepoMark repo={projectGroupMarkRepo(group)} size="md" />
      ) : (
        <Glyph className="size-3" />
      )}
    </div>
  )
}
