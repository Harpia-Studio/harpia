import * as Schema from "effect/Schema";
import { CodeGraphUpdateConfigInput } from "./codeGraph.ts";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.mcpServerProbe]: AuthProvidersManageScope,
  [WS_METHODS.pluginsAddSource]: AuthProvidersManageScope,
  [WS_METHODS.pluginsSyncSource]: AuthProvidersManageScope,
  [WS_METHODS.pluginsRemoveSource]: AuthProvidersManageScope,
  [WS_METHODS.pluginsInstall]: AuthProvidersManageScope,
  [WS_METHODS.pluginsUninstall]: AuthProvidersManageScope,
  [WS_METHODS.pluginsToggle]: AuthProvidersManageScope,
  [WS_METHODS.pluginsAddSkill]: AuthProvidersManageScope,
  [WS_METHODS.pluginsUpdateSkill]: AuthProvidersManageScope,
  [WS_METHODS.pluginsRemoveSkill]: AuthProvidersManageScope,
  [WS_METHODS.pluginsToggleSkill]: AuthProvidersManageScope,
  [WS_METHODS.pluginsSetSkillMode]: AuthProvidersManageScope,
  [WS_METHODS.pluginsSetPluginSkillsMode]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  [WS_METHODS.wakatimeUpdateConfig]: AuthProvidersManageScope,
  [WS_METHODS.wakatimeTestConnection]: AuthProvidersManageScope,
  [WS_METHODS.emailConfigure]: AuthProvidersManageScope,
  [WS_METHODS.emailTest]: AuthProvidersManageScope,
  [WS_METHODS.emailDisconnect]: AuthProvidersManageScope,
  [WS_METHODS.emailSetDefault]: AuthProvidersManageScope,
  // Hooks and agent workflows write executable commands or Python scripts on the host.
  [WS_METHODS.hooksWorkflowsUpsertHook]: AuthTerminalOperateScope,
  [WS_METHODS.hooksWorkflowsDeleteHook]: AuthTerminalOperateScope,
  [WS_METHODS.hooksWorkflowsToggleAntigravityGroup]: AuthTerminalOperateScope,
  [WS_METHODS.hooksWorkflowsSaveWorkflow]: AuthTerminalOperateScope,
  [WS_METHODS.hooksWorkflowsDeleteWorkflow]: AuthTerminalOperateScope,
  [WS_METHODS.hooksWorkflowsSyncBuiltinGuards]: AuthTerminalOperateScope,
  [WS_METHODS.wakatimeRecordHeartbeat]: AuthOrchestrationOperateScope,
  [WS_METHODS.wakatimeFlushQueue]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceRemoveTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.agentFeedbackList]: AuthDiagnosticsReadScope,
  [WS_METHODS.agentFeedbackClear]: AuthEnvironmentMaintainScope,
  // Vault operations mutate encrypted credentials or execute authenticated tools.
  [WS_METHODS.vaultUpsertSecret]: AuthProvidersManageScope,
  [WS_METHODS.vaultDeleteSecret]: AuthProvidersManageScope,
  [WS_METHODS.vaultRevealSecret]: AuthProvidersManageScope,
  [WS_METHODS.vaultImportDotEnv]: AuthProvidersManageScope,
  [WS_METHODS.vaultUpsertApiKey]: AuthProvidersManageScope,
  [WS_METHODS.vaultDeleteApiKey]: AuthProvidersManageScope,
  [WS_METHODS.vaultExecuteHttp]: AuthProvidersManageScope,
  [WS_METHODS.vaultUpsertCliProfile]: AuthProvidersManageScope,
  [WS_METHODS.vaultDeleteCliProfile]: AuthProvidersManageScope,
  [WS_METHODS.vaultRunCli]: AuthProvidersManageScope,
  [WS_METHODS.vaultRunWithSecrets]: AuthProvidersManageScope,
  [WS_METHODS.vaultUpdateShieldConfig]: AuthProvidersManageScope,
  [WS_METHODS.vaultCheckShieldPath]: AuthProvidersManageScope,
  [WS_METHODS.vaultUpdateSudoConfig]: AuthProvidersManageScope,
  [WS_METHODS.vaultSetSudoPassword]: AuthProvidersManageScope,
  [WS_METHODS.vaultExecuteSudo]: AuthProvidersManageScope,
  [WS_METHODS.vaultCreateGrant]: AuthProvidersManageScope,
  [WS_METHODS.vaultRevokeGrant]: AuthProvidersManageScope,
  [WS_METHODS.vaultRotateKey]: AuthProvidersManageScope,
  [WS_METHODS.vaultUpsertWebCredential]: AuthProvidersManageScope,
  [WS_METHODS.vaultDeleteWebCredential]: AuthProvidersManageScope,
  [WS_METHODS.vaultStartPasskeyRegistration]: AuthProvidersManageScope,
  [WS_METHODS.vaultCancelPasskeyRegistration]: AuthProvidersManageScope,
  [WS_METHODS.vaultRevokePasskey]: AuthProvidersManageScope,
  [WS_METHODS.vaultDeletePasskey]: AuthProvidersManageScope,
  [WS_METHODS.vaultRespondSsoChallenge]: AuthProvidersManageScope,
  [WS_METHODS.vaultStartCliSsoLogin]: AuthProvidersManageScope,
  [WS_METHODS.vaultDiscoverLocalClis]: AuthProvidersManageScope,
  [WS_METHODS.vaultPreviewTotpCode]: AuthProvidersManageScope,
  [WS_METHODS.securityGetAuditLog]: AuthProvidersManageScope,
  [WS_METHODS.securityVerifyAuditLog]: AuthProvidersManageScope,
  [WS_METHODS.securityExportAuditLog]: AuthProvidersManageScope,
  // Project Policy mutations and approvals govern agent permissions and guard hooks.
  [WS_METHODS.policyUpsertRule]: AuthProvidersManageScope,
  [WS_METHODS.policyDeleteRule]: AuthProvidersManageScope,
  [WS_METHODS.policyUpdatePeerGuard]: AuthProvidersManageScope,
  [WS_METHODS.policyEvaluateAction]: AuthProvidersManageScope,
  [WS_METHODS.policyDecideApproval]: AuthProvidersManageScope,
  [WS_METHODS.policyInstallGuardHook]: AuthProvidersManageScope,
  [WS_METHODS.policyUninstallGuardHook]: AuthProvidersManageScope,
  // Global rules sync writes to provider instruction files in the user's home directory.
  [WS_METHODS.globalRulesSaveContent]: AuthProvidersManageScope,
  [WS_METHODS.globalRulesSyncTargets]: AuthProvidersManageScope,
  [WS_METHODS.globalRulesUpdatePreferences]: AuthProvidersManageScope,
  [WS_METHODS.globalRulesRestoreBackup]: AuthProvidersManageScope,
  // AI Memory configuration changes external provider endpoints, CLI binaries, or credentials.
  [WS_METHODS.aiMemoryUpdateConfig]: AuthProvidersManageScope,
  [WS_METHODS.aiMemoryTestConnection]: AuthProvidersManageScope,
  [WS_METHODS.aiMemorySetProjectLink]: AuthProvidersManageScope,
  // CodeGraph configuration and binary install change host executables; indexing mutates repo indexes.
  [WS_METHODS.codeGraphUpdateConfig]: AuthProvidersManageScope,
  [WS_METHODS.codeGraphInstallBinary]: AuthProvidersManageScope,
  [WS_METHODS.codeGraphIndex]: AuthOrchestrationOperateScope,
  [WS_METHODS.codeGraphSync]: AuthOrchestrationOperateScope,
  [WS_METHODS.codeGraphCancelQueue]: AuthOrchestrationOperateScope,
  [WS_METHODS.codeGraphRemoveIndex]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabConnect]: AuthProvidersManageScope,
  [WS_METHODS.collabDisconnect]: AuthProvidersManageScope,
  [WS_METHODS.collabExportBackupKey]: AuthProvidersManageScope,
  [WS_METHODS.collabRestoreBackupKey]: AuthProvidersManageScope,
  [WS_METHODS.collabCreateInvite]: AuthProvidersManageScope,
  [WS_METHODS.collabRevokeInvite]: AuthProvidersManageScope,
  [WS_METHODS.collabRevokeMember]: AuthProvidersManageScope,
  [WS_METHODS.collabCreateThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabAddMember]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabPublishRevision]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabSendMessage]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabCreatePin]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabReplyPin]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabSetPinStatus]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabSetVerdict]: AuthOrchestrationOperateScope,
  [WS_METHODS.collabHostStart]: AuthProvidersManageScope,
  [WS_METHODS.collabHostStop]: AuthProvidersManageScope,
  // Creating a frozen telemetry scope writes persistent scope state; local export writes to disk.
  [WS_METHODS.serverTelemetryCreateScope]: AuthSettingsWriteScope,
  [WS_METHODS.serverTelemetryExportAtelLocal]: AuthFilesystemWriteScope,
  [WS_METHODS.deviceCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.deviceRemove]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodeCodeGraphUpdateConfig = Schema.decodeUnknownSync(CodeGraphUpdateConfigInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (
    method === WS_METHODS.serverCheckSecretSource ||
    method === WS_METHODS.wakatimeUpdateConfig ||
    method === WS_METHODS.wakatimeTestConnection
  ) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  if (method === WS_METHODS.codeGraphUpdateConfig) {
    if (input !== undefined) {
      const payload = decodeCodeGraphUpdateConfig(input);
      if (typeof payload.binaryPath === "string" && payload.binaryPath.trim().length > 0) {
        return [AuthSettingsWriteScope, AuthProvidersManageScope, AuthTerminalOperateScope];
      }
    }
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  if (
    method === WS_METHODS.vaultUpsertSecret ||
    method === WS_METHODS.vaultDeleteSecret ||
    method === WS_METHODS.vaultRevealSecret ||
    method === WS_METHODS.vaultImportDotEnv ||
    method === WS_METHODS.vaultUpsertApiKey ||
    method === WS_METHODS.vaultDeleteApiKey ||
    method === WS_METHODS.vaultExecuteHttp ||
    method === WS_METHODS.vaultUpsertCliProfile ||
    method === WS_METHODS.vaultDeleteCliProfile ||
    method === WS_METHODS.vaultRunCli ||
    method === WS_METHODS.vaultRunWithSecrets ||
    method === WS_METHODS.vaultUpdateShieldConfig ||
    method === WS_METHODS.vaultUpdateSudoConfig ||
    method === WS_METHODS.vaultSetSudoPassword ||
    method === WS_METHODS.vaultExecuteSudo ||
    method === WS_METHODS.vaultCreateGrant ||
    method === WS_METHODS.vaultRevokeGrant ||
    method === WS_METHODS.vaultRotateKey ||
    method === WS_METHODS.vaultUpsertWebCredential ||
    method === WS_METHODS.vaultDeleteWebCredential ||
    method === WS_METHODS.vaultStartPasskeyRegistration ||
    method === WS_METHODS.vaultCancelPasskeyRegistration ||
    method === WS_METHODS.vaultRevokePasskey ||
    method === WS_METHODS.vaultDeletePasskey ||
    method === WS_METHODS.vaultRespondSsoChallenge ||
    method === WS_METHODS.vaultStartCliSsoLogin ||
    method === WS_METHODS.policyUpsertRule ||
    method === WS_METHODS.policyDeleteRule ||
    method === WS_METHODS.policyUpdatePeerGuard ||
    method === WS_METHODS.policyDecideApproval ||
    method === WS_METHODS.policyInstallGuardHook ||
    method === WS_METHODS.policyUninstallGuardHook ||
    method === WS_METHODS.globalRulesSaveContent ||
    method === WS_METHODS.globalRulesSyncTargets ||
    method === WS_METHODS.globalRulesUpdatePreferences ||
    method === WS_METHODS.globalRulesRestoreBackup ||
    method === WS_METHODS.aiMemoryUpdateConfig ||
    method === WS_METHODS.aiMemoryTestConnection ||
    method === WS_METHODS.aiMemorySetProjectLink ||
    method === WS_METHODS.codeGraphInstallBinary ||
    method === WS_METHODS.pluginsAddSource ||
    method === WS_METHODS.pluginsSyncSource ||
    method === WS_METHODS.pluginsRemoveSource ||
    method === WS_METHODS.pluginsInstall ||
    method === WS_METHODS.pluginsUninstall ||
    method === WS_METHODS.pluginsToggle ||
    method === WS_METHODS.pluginsAddSkill ||
    method === WS_METHODS.pluginsUpdateSkill ||
    method === WS_METHODS.pluginsRemoveSkill ||
    method === WS_METHODS.pluginsToggleSkill ||
    method === WS_METHODS.pluginsSetSkillMode ||
    method === WS_METHODS.pluginsSetPluginSkillsMode
  ) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  if (
    method === WS_METHODS.hooksWorkflowsUpsertHook ||
    method === WS_METHODS.hooksWorkflowsDeleteHook ||
    method === WS_METHODS.hooksWorkflowsToggleAntigravityGroup ||
    method === WS_METHODS.hooksWorkflowsSaveWorkflow ||
    method === WS_METHODS.hooksWorkflowsDeleteWorkflow ||
    method === WS_METHODS.hooksWorkflowsSyncBuiltinGuards
  ) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope, AuthTerminalOperateScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
