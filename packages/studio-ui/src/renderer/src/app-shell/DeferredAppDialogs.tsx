import { BrowserPagePrompts } from '../components/browser-pane/page-prompts/browser-page-prompts'
import { AddToChatPointMenuHost } from '../components/native-chat/selection-quotes/AddToChatPointMenuHost'
import { BrowserWebAuthnAccountDialog } from '../components/browser-pane/page-prompts/browser-webauthn-account-dialog'
import { BrowserExtensionInstallDialog } from '../components/browser-pane/page-prompts/browser-extension-install-dialog'
import { AgentSecretApprovalDialog } from '../components/settings/secrets-vault/AgentSecretApprovalDialog'
import { PlainSshTerminalPanels } from '../components/plain-ssh-terminal/PlainSshTerminalPanels'
import { PluginShotReplayMount } from '../components/plugins/view/PluginShotReplayMount'
import { PluginUpdateReviewHost } from '../components/plugins/dialogs/PluginUpdateReviewHost'
import { SkillFreshnessNudge } from '../components/skills/freshness/SkillFreshnessNudge'
import WorktreeBaseFallbackDialog from '../components/sidebar/workspace-creation/base-ref-update/WorktreeBaseFallbackDialog'
import AccountSwitchDialog from '../components/provider-accounts/account-switch/AccountSwitchDialog'
import PinnedTabCloseDialog from '../components/terminal-pane/layout/close/PinnedTabCloseDialog'
import RunningTerminalCloseDialog from '../components/terminal-pane/layout/close/RunningTerminalCloseDialog'

export function DeferredConfirmationDialogs(): React.JSX.Element {
  return (
    <>
      <BrowserPagePrompts />
      <AddToChatPointMenuHost />
    </>
  )
}

export function DeferredLinkRoutingDialogs(): React.JSX.Element {
  return (
    <>
      <BrowserWebAuthnAccountDialog />
      <BrowserExtensionInstallDialog />
      <AgentSecretApprovalDialog />
    </>
  )
}

export function DeferredPostConfirmationHosts(): React.JSX.Element {
  return (
    <>
      <PlainSshTerminalPanels />
      <PluginShotReplayMount />
      <PluginUpdateReviewHost />
    </>
  )
}

export function DeferredGlobalDialogs(): React.JSX.Element {
  return (
    <>
      <SkillFreshnessNudge />
      <WorktreeBaseFallbackDialog />
      <AccountSwitchDialog agent="claude" />
      <AccountSwitchDialog agent="antigravity" />
      <PinnedTabCloseDialog />
      <RunningTerminalCloseDialog />
    </>
  )
}
