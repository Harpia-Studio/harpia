import { SKILLS_CLI_VERSION } from '../../../../../shared/skills/installation/agent-feature-install-commands'
import {
  ORCA_CLI_SKILL_NAME,
  ORCA_LINEAR_SKILL_NAME,
  ORCHESTRATION_SKILL_NAME
} from './agent-feature-skill-names'

export const HARPIA_SKILLS_REPOSITORY_URL = 'https://github.com/Harpia-Studio/harpia'

export function resolveHarpiaSkillsGitRef(sourceCommit: string | undefined): string {
  const trimmed = sourceCommit?.trim() ?? ''
  if (!trimmed || trimmed.startsWith('harpia-') || trimmed.includes('@')) {
    return 'main'
  }
  return trimmed
}

/** The interactive install, pinned to this build; also the update, since `add` re-copies. */
export function buildAgentFeatureSkillInstallCommand(
  skillNames: readonly string[],
  sourceCommit: string | undefined = typeof ORCA_BUILD_COMMIT === 'string'
    ? ORCA_BUILD_COMMIT
    : undefined
): string {
  if (skillNames.length === 0) {
    throw new Error('At least one skill name is required.')
  }
  const ref = resolveHarpiaSkillsGitRef(sourceCommit)
  const skillArgs = skillNames.flatMap((name) => ['--skill', name])
  return [
    'npx',
    `skills@${SKILLS_CLI_VERSION}`,
    'add',
    `${HARPIA_SKILLS_REPOSITORY_URL}/tree/${ref}`,
    ...skillArgs,
    '--global'
  ].join(' ')
}

export const ORCHESTRATION_SKILL_INSTALL_COMMAND = buildAgentFeatureSkillInstallCommand([
  ORCHESTRATION_SKILL_NAME
])

export const ORCA_CLI_ORCHESTRATION_SKILL_INSTALL_COMMAND = buildAgentFeatureSkillInstallCommand([
  ORCA_CLI_SKILL_NAME,
  ORCHESTRATION_SKILL_NAME
])

export const ORCA_LINEAR_SKILL_INSTALL_COMMAND = buildAgentFeatureSkillInstallCommand([
  ORCA_LINEAR_SKILL_NAME
])
