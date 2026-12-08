// The one sentence both the host and the desktop use for a multi-repo removal refused over unsaved
// work: the desktop matches it to offer Force Delete, an agent reads it to know --force exists.
export const REPO_WORKSPACE_WORK_REFUSAL =
  'holds work that is not in its base branch. Merge it first, or force the removal to discard it.'

/** The message a host throws when a workspace delete or a remove-repo would lose work. */
export function repoWorkspaceWorkRefusal(
  subject: 'workspace' | 'project',
  findings: readonly string[]
): string {
  const lead =
    subject === 'workspace'
      ? 'Nothing was deleted: this workspace'
      : 'Nothing was removed: this project'
  return `${lead} ${REPO_WORKSPACE_WORK_REFUSAL} ${findings.join('; ')}.`
}

export function isRepoWorkspaceWorkRefusal(message: string): boolean {
  return message.includes(REPO_WORKSPACE_WORK_REFUSAL)
}
