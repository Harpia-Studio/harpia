import type { Translate } from '@/i18n/use-translate'
import { translate } from '@/i18n/i18n'
import { ActiveSettingsSectionProvider } from '../section-layout/SettingsSection'
import { SettingsContentScrollElementProvider } from '../page/settings-content-scroll-element'
import { getSettingsHostServerName, type SettingsRenderContext } from '../page/settings-render-context'
import { PickedSettingsHostProvider } from '../host-scope/setting-scope-label'
import {
  renderAccountsSettingsSection,
  renderAgentsSettingsSection,
  renderAiMemorySettingsSection,
  renderDesktopCapabilitySettingsSections,
  renderGlobalRulesSettingsSection,
  renderLinearSettingsSection,
  renderMcpServersSettingsSection,
  renderOrchestrationSettingsSection
} from '../page/settings-capability-section-renderers'
import {
  renderArtifactsSettingsSection,
  renderSessionHistorySettingsSection,
  renderAutomationsSettingsSection,
  renderGeneralSettingsSection,
  renderIntegrationsSettingsSection,
  renderMobileSettingsSection,
  renderOrcaAccountSettingsSection,
  renderSetupGuideSettingsSection,
  renderShareSkillsSettingsSection,
  renderSharedLinksSettingsSection,
  renderHourTrackingSettingsSection,
  renderWorkspaceCleanupSettingsSection
} from '../page/settings-setup-workflow-section-renderers'
import {
  renderGitSettingsSection,
  renderTasksSettingsSection
} from '../page/settings-git-task-section-renderers'
import {
  renderBrowserSettingsSection,
  renderFloatingWorkspaceSettingsSection,
  renderMobileEmulatorSettingsSection,
  renderQuickCommandsSettingsSection,
  renderTerminalSettingsSection
} from '../page/settings-interface-primary-section-renderers'
import {
  renderAppearanceSettingsSection,
  renderChatSettingsSection,
  renderInputSettingsSection,
  renderNotificationsSettingsSection,
  renderShortcutsSettingsSection,
  renderStatsSettingsSection
} from '../page/settings-interface-secondary-section-renderers'
import {
  renderAgentPolicySettingsSection,
  renderDeveloperPermissionsSettingsSection,
  renderPrivacySettingsSection,
  renderServersSettingsSection,
  renderSshSettingsSection
} from '../page/settings-remote-security-section-renderers'
import {
  renderAdvancedSettingsSection,
  renderDevSettingsSection,
  renderExperimentalSettingsSection,
  renderPluginsSettingsSection
} from '../page/settings-advanced-section-renderers'
import { renderProjectSettingsSections } from '../page/settings-project-section-renderer'
import { renderBotsSettingsSections } from '../bots/settings-bots-section-renderer'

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
  const detailContext: SettingsRenderContext = {
    ...context,
    view: {
      ...context.view,
      isSectionMounted: (id: string) => id === sectionId || context.view.isSectionMounted(id)
    }
  }

  return (
    <SettingsContentScrollElementProvider value={interactions.contentScrollElement}>
      <ActiveSettingsSectionProvider value={sectionId}>
        <PickedSettingsHostProvider
          value={model.isWebClient ? null : getSettingsHostServerName(model, t)}
        >
          {renderAgentsSettingsSection(detailContext, t)}
          {renderAiMemorySettingsSection(detailContext, t)}
          {renderGlobalRulesSettingsSection(detailContext, t)}
          {renderMcpServersSettingsSection(detailContext, t)}
          {renderAccountsSettingsSection(detailContext, t)}
          {renderOrchestrationSettingsSection(detailContext, t)}
          {renderLinearSettingsSection(detailContext, t)}
          {renderDesktopCapabilitySettingsSections(detailContext, t)}
          {renderOrcaAccountSettingsSection(detailContext, t)}
          {renderSetupGuideSettingsSection(detailContext, t)}
          {renderGeneralSettingsSection(detailContext, t)}
          {renderWorkspaceCleanupSettingsSection(detailContext, t)}
          {renderIntegrationsSettingsSection(detailContext, t)}
          {renderBotsSettingsSections(detailContext)}
          {renderMobileSettingsSection(detailContext, t)}
          {renderAutomationsSettingsSection(detailContext, t)}
          {renderArtifactsSettingsSection(detailContext, t)}
          {renderShareSkillsSettingsSection(detailContext, t)}
          {renderSharedLinksSettingsSection(detailContext, t)}
          {renderSessionHistorySettingsSection(detailContext, t)}
          {renderHourTrackingSettingsSection(detailContext, t)}
          {renderGitSettingsSection(detailContext, t)}
          {renderTasksSettingsSection(detailContext, t)}
          {renderTerminalSettingsSection(detailContext, t)}
          {renderQuickCommandsSettingsSection(detailContext, t)}
          {renderBrowserSettingsSection(detailContext, t)}
          {renderMobileEmulatorSettingsSection(detailContext, t)}
          {renderFloatingWorkspaceSettingsSection(detailContext, t)}
          {renderAppearanceSettingsSection(detailContext, t)}
          {renderChatSettingsSection(detailContext)}
          {renderInputSettingsSection(detailContext, t)}
          {renderNotificationsSettingsSection(detailContext, t)}
          {renderShortcutsSettingsSection(detailContext, t)}
          {renderStatsSettingsSection(detailContext, t)}
          {renderServersSettingsSection(detailContext, t)}
          {renderSshSettingsSection(detailContext, t)}
          {renderAgentPolicySettingsSection(detailContext, t)}
          {renderDeveloperPermissionsSettingsSection(detailContext, t)}
          {renderPrivacySettingsSection(detailContext, t)}
          {renderAdvancedSettingsSection(detailContext, t)}
          {renderDevSettingsSection(detailContext, t)}
          {renderExperimentalSettingsSection(detailContext, t)}
          {renderPluginsSettingsSection(detailContext)}
          {renderProjectSettingsSections(detailContext, t)}
        </PickedSettingsHostProvider>
      </ActiveSettingsSectionProvider>
    </SettingsContentScrollElementProvider>
  )
}
