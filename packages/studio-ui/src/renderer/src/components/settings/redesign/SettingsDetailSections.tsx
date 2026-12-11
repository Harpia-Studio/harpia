import { Suspense, lazy, useMemo, type ComponentType } from 'react'
import type { Translate } from '@/i18n/use-translate'
import { translate } from '@/i18n/i18n'
import { ActiveSettingsSectionProvider } from '../section-layout/SettingsSection'
import { SettingsContentScrollElementProvider } from '../page/settings-content-scroll-element'
import { getSettingsHostServerName, type SettingsRenderContext } from '../page/settings-render-context'
import { PickedSettingsHostProvider } from '../host-scope/setting-scope-label'
import { isBotsSettingsSection } from '../bots/bot-settings-section-ids'
import { PROJECT_SETTINGS_SECTION_ID } from '../navigation/settings-navigation-types'
import {
  DelayedSettingsPaneSkeleton,
  resolveSettingsSkeletonVariant
} from './SettingsSkeletons'

type LazySectionGroupProps = {
  context: SettingsRenderContext
  sectionId: string
  t: Translate
}

type LazySectionGroupComponent = ComponentType<LazySectionGroupProps>

const LazyCapabilitySections = lazy(async () => {
  const mod = await import('../page/settings-capability-section-renderers')
  const CapabilitySections = ({ context, sectionId, t }: LazySectionGroupProps) => {
    switch (sectionId) {
      case 'agents':
        return mod.renderAgentsSettingsSection(context, t)
      case 'ai-memory':
        return mod.renderAiMemorySettingsSection(context, t)
      case 'global-rules':
        return mod.renderGlobalRulesSettingsSection(context, t)
      case 'mcp-servers':
        return mod.renderMcpServersSettingsSection(context, t)
      case 'accounts':
        return mod.renderAccountsSettingsSection(context, t)
      case 'orchestration':
        return mod.renderOrchestrationSettingsSection(context, t)
      case 'linear':
        return mod.renderLinearSettingsSection(context, t)
      case 'api-keys':
      case 'managed-sudo':
      case 'computer-use':
      case 'voice':
        return mod.renderDesktopCapabilitySettingsSections(context, t)
      default:
        return null
    }
  }
  return { default: CapabilitySections }
})

const LazySetupWorkflowSections = lazy(async () => {
  const mod = await import('../page/settings-setup-workflow-section-renderers')
  const SetupWorkflowSections = ({ context, sectionId, t }: LazySectionGroupProps) => {
    switch (sectionId) {
      case 'orca-account':
        return mod.renderOrcaAccountSettingsSection(context, t)
      case 'setup-guide':
        return mod.renderSetupGuideSettingsSection(context, t)
      case 'general':
        return mod.renderGeneralSettingsSection(context, t)
      case 'workspace-cleanup':
        return mod.renderWorkspaceCleanupSettingsSection(context, t)
      case 'integrations':
        return mod.renderIntegrationsSettingsSection(context, t)
      case 'mobile':
        return mod.renderMobileSettingsSection(context, t)
      case 'automations':
        return mod.renderAutomationsSettingsSection(context, t)
      case 'artifacts':
        return mod.renderArtifactsSettingsSection(context, t)
      case 'share-skills':
        return mod.renderShareSkillsSettingsSection(context, t)
      case 'shared-links':
        return mod.renderSharedLinksSettingsSection(context, t)
      case 'session-history':
        return mod.renderSessionHistorySettingsSection(context, t)
      case 'hour-tracking':
        return mod.renderHourTrackingSettingsSection(context, t)
      default:
        return null
    }
  }
  return { default: SetupWorkflowSections }
})

const LazyGitTaskSections = lazy(async () => {
  const mod = await import('../page/settings-git-task-section-renderers')
  const GitTaskSections = ({ context, sectionId, t }: LazySectionGroupProps) => {
    switch (sectionId) {
      case 'git':
        return mod.renderGitSettingsSection(context, t)
      case 'tasks':
        return mod.renderTasksSettingsSection(context, t)
      default:
        return null
    }
  }
  return { default: GitTaskSections }
})

const LazyInterfacePrimarySections = lazy(async () => {
  const mod = await import('../page/settings-interface-primary-section-renderers')
  const InterfacePrimarySections = ({ context, sectionId, t }: LazySectionGroupProps) => {
    switch (sectionId) {
      case 'terminal':
        return mod.renderTerminalSettingsSection(context, t)
      case 'quick-commands':
        return mod.renderQuickCommandsSettingsSection(context, t)
      case 'browser':
        return mod.renderBrowserSettingsSection(context, t)
      case 'mobile-emulator':
        return mod.renderMobileEmulatorSettingsSection(context, t)
      case 'floating-workspace':
        return mod.renderFloatingWorkspaceSettingsSection(context, t)
      default:
        return null
    }
  }
  return { default: InterfacePrimarySections }
})

const LazyInterfaceSecondarySections = lazy(async () => {
  const mod = await import('../page/settings-interface-secondary-section-renderers')
  const InterfaceSecondarySections = ({ context, sectionId, t }: LazySectionGroupProps) => {
    switch (sectionId) {
      case 'appearance':
        return mod.renderAppearanceSettingsSection(context, t)
      case 'chat':
        return mod.renderChatSettingsSection(context)
      case 'input':
        return mod.renderInputSettingsSection(context, t)
      case 'notifications':
        return mod.renderNotificationsSettingsSection(context, t)
      case 'shortcuts':
        return mod.renderShortcutsSettingsSection(context, t)
      case 'stats':
        return mod.renderStatsSettingsSection(context, t)
      default:
        return null
    }
  }
  return { default: InterfaceSecondarySections }
})

const LazyRemoteSecuritySections = lazy(async () => {
  const mod = await import('../page/settings-remote-security-section-renderers')
  const RemoteSecuritySections = ({ context, sectionId, t }: LazySectionGroupProps) => {
    switch (sectionId) {
      case 'agent-policy':
        return mod.renderAgentPolicySettingsSection(context, t)
      case 'harpia-hub':
        return mod.renderHarpiaHubSettingsSection(context)
      case 'design-studio':
        return mod.renderDesignStudioSettingsSection(context)
      case 'servers':
        return mod.renderServersSettingsSection(context, t)
      case 'ssh':
        return mod.renderSshSettingsSection(context, t)
      case 'developer-permissions':
        return mod.renderDeveloperPermissionsSettingsSection(context, t)
      case 'privacy':
        return mod.renderPrivacySettingsSection(context, t)
      default:
        return null
    }
  }
  return { default: RemoteSecuritySections }
})

const LazyAdvancedSections = lazy(async () => {
  const mod = await import('../page/settings-advanced-section-renderers')
  const AdvancedSections = ({ context, sectionId, t }: LazySectionGroupProps) => {
    switch (sectionId) {
      case 'advanced':
        return mod.renderAdvancedSettingsSection(context, t)
      case 'dev':
        return mod.renderDevSettingsSection(context, t)
      case 'experimental':
        return mod.renderExperimentalSettingsSection(context, t)
      case 'plugins':
        return mod.renderPluginsSettingsSection(context)
      default:
        return null
    }
  }
  return { default: AdvancedSections }
})

const LazyBotsSections = lazy(async () => {
  const mod = await import('../bots/settings-bots-section-renderer')
  const BotsSections = ({ context }: LazySectionGroupProps) => (
    <>{mod.renderBotsSettingsSections(context)}</>
  )
  return { default: BotsSections }
})

const LazyProjectSections = lazy(async () => {
  const mod = await import('../page/settings-project-section-renderer')
  const ProjectSections = ({ context, t }: LazySectionGroupProps) => (
    <>{mod.renderProjectSettingsSections(context, t)}</>
  )
  return { default: ProjectSections }
})

const SECTION_GROUP_BY_ID: Record<string, LazySectionGroupComponent> = {
  agents: LazyCapabilitySections,
  'ai-memory': LazyCapabilitySections,
  'global-rules': LazyCapabilitySections,
  'mcp-servers': LazyCapabilitySections,
  accounts: LazyCapabilitySections,
  orchestration: LazyCapabilitySections,
  linear: LazyCapabilitySections,
  'api-keys': LazyCapabilitySections,
  'managed-sudo': LazyCapabilitySections,
  'computer-use': LazyCapabilitySections,
  voice: LazyCapabilitySections,
  'orca-account': LazySetupWorkflowSections,
  'setup-guide': LazySetupWorkflowSections,
  general: LazySetupWorkflowSections,
  'workspace-cleanup': LazySetupWorkflowSections,
  integrations: LazySetupWorkflowSections,
  mobile: LazySetupWorkflowSections,
  automations: LazySetupWorkflowSections,
  artifacts: LazySetupWorkflowSections,
  'share-skills': LazySetupWorkflowSections,
  'shared-links': LazySetupWorkflowSections,
  'session-history': LazySetupWorkflowSections,
  'hour-tracking': LazySetupWorkflowSections,
  git: LazyGitTaskSections,
  tasks: LazyGitTaskSections,
  terminal: LazyInterfacePrimarySections,
  'quick-commands': LazyInterfacePrimarySections,
  browser: LazyInterfacePrimarySections,
  'mobile-emulator': LazyInterfacePrimarySections,
  'floating-workspace': LazyInterfacePrimarySections,
  appearance: LazyInterfaceSecondarySections,
  chat: LazyInterfaceSecondarySections,
  input: LazyInterfaceSecondarySections,
  notifications: LazyInterfaceSecondarySections,
  shortcuts: LazyInterfaceSecondarySections,
  stats: LazyInterfaceSecondarySections,
  'agent-policy': LazyRemoteSecuritySections,
  'harpia-hub': LazyRemoteSecuritySections,
  'design-studio': LazyRemoteSecuritySections,
  servers: LazyRemoteSecuritySections,
  ssh: LazyRemoteSecuritySections,
  'developer-permissions': LazyRemoteSecuritySections,
  privacy: LazyRemoteSecuritySections,
  advanced: LazyAdvancedSections,
  dev: LazyAdvancedSections,
  experimental: LazyAdvancedSections,
  plugins: LazyAdvancedSections
}

export const HANDLED_SETTINGS_DETAIL_SECTION_IDS: readonly string[] =
  Object.keys(SECTION_GROUP_BY_ID)

export function hasSettingsDetailSection(sectionId: string): boolean {
  return resolveLazySectionGroup(sectionId) !== null
}

function resolveLazySectionGroup(sectionId: string): LazySectionGroupComponent | null {
  const directMatch = SECTION_GROUP_BY_ID[sectionId]
  if (directMatch) {
    return directMatch
  }
  if (isBotsSettingsSection(sectionId)) {
    return LazyBotsSections
  }
  if (
    sectionId === PROJECT_SETTINGS_SECTION_ID ||
    sectionId.startsWith('repo-') ||
    sectionId.startsWith('group-')
  ) {
    return LazyProjectSections
  }
  return null
}

const SECTION_PREFETCH_BY_GROUP = new Map<LazySectionGroupComponent, () => Promise<unknown>>([
  [LazyCapabilitySections, () => import('../page/settings-capability-section-renderers')],
  [LazySetupWorkflowSections, () => import('../page/settings-setup-workflow-section-renderers')],
  [LazyGitTaskSections, () => import('../page/settings-git-task-section-renderers')],
  [LazyInterfacePrimarySections, () => import('../page/settings-interface-primary-section-renderers')],
  [
    LazyInterfaceSecondarySections,
    () => import('../page/settings-interface-secondary-section-renderers')
  ],
  [LazyRemoteSecuritySections, () => import('../page/settings-remote-security-section-renderers')],
  [LazyAdvancedSections, () => import('../page/settings-advanced-section-renderers')],
  [LazyBotsSections, () => import('../bots/settings-bots-section-renderer')],
  [LazyProjectSections, () => import('../page/settings-project-section-renderer')]
])

/** Warms the dynamic chunk for a detail section on sidebar hover/focus so navigation feels instant. */
export function prefetchSettingsSectionGroup(sectionId: string): void {
  const group = resolveLazySectionGroup(sectionId)
  if (!group) {
    return
  }
  const loader = SECTION_PREFETCH_BY_GROUP.get(group)
  if (loader) {
    void loader().catch(() => {})
  }
}

type SettingsDetailSectionsProps = {
  context: SettingsRenderContext
  sectionId: string
  t?: Translate
}

export function SettingsDetailSections({
  context,
  sectionId,
  t = translate
}: SettingsDetailSectionsProps): React.JSX.Element {
  const { model, interactions } = context

  // Force the targeted legacy section to mount when displayed inside a consolidated hub.
  const detailContext = useMemo<SettingsRenderContext>(
    () => ({
      ...context,
      view: {
        ...context.view,
        isSectionMounted: (id: string) => id === sectionId || context.view.isSectionMounted(id)
      }
    }),
    [context, sectionId]
  )

  const SectionGroup = resolveLazySectionGroup(sectionId)

  return (
    <SettingsContentScrollElementProvider value={interactions.contentScrollElement}>
      <ActiveSettingsSectionProvider value={sectionId}>
        <PickedSettingsHostProvider
          value={model.isWebClient ? null : getSettingsHostServerName(model, t)}
        >
          {SectionGroup ? (
            <Suspense
              fallback={
                <DelayedSettingsPaneSkeleton
                  variant={resolveSettingsSkeletonVariant(sectionId)}
                  label="Loading section"
                />
              }
            >
              <SectionGroup context={detailContext} sectionId={sectionId} t={t} />
            </Suspense>
          ) : null}
        </PickedSettingsHostProvider>
      </ActiveSettingsSectionProvider>
    </SettingsContentScrollElementProvider>
  )
}
