import {
  OrchestrationV2SearchThreadError,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2SearchThreadsInput,
  OrchestrationV2SearchThreadsResult,
} from "./orchestrationV2.ts";
import { OrchestrationDispatchCommandError } from "./orchestrationDispatch.ts";
import {
  PolicyDecideApprovalInput,
  PolicyDeleteRuleInput,
  PolicyEvaluateActionInput,
  PolicyEvaluationResult,
  PolicyGuardHookInput,
  PolicyGuardHookStatus,
  PolicySnapshot,
  PolicyUpdatePeerGuardInput,
  PolicyUpsertRuleInput,
  ProjectPolicyError,
} from "./projectPolicy.ts";
import {
  GlobalRulesError,
  GlobalRulesRestoreBackupInput,
  GlobalRulesSaveContentInput,
  GlobalRulesSnapshot,
  GlobalRulesSyncTargetsInput,
  GlobalRulesUpdatePreferencesInput,
} from "./globalRules.ts";
import {
  AgentWorkflowDocument,
  HooksWorkflowsDeleteHookInput,
  HooksWorkflowsDeleteWorkflowInput,
  HooksWorkflowsError,
  HooksWorkflowsGetSnapshotInput,
  HooksWorkflowsReadWorkflowInput,
  HooksWorkflowsSaveWorkflowInput,
  HooksWorkflowsSnapshot,
  HooksWorkflowsSyncBuiltinGuardsInput,
  HooksWorkflowsToggleAntigravityGroupInput,
  HooksWorkflowsUpsertHookInput,
} from "./hooksWorkflows.ts";
import {
  AiMemoryConnectionStatus,
  AiMemoryError,
  AiMemoryPage,
  AiMemoryProjectLink,
  AiMemoryQueryInput,
  AiMemoryQueryResult,
  AiMemoryReadPageInput,
  AiMemoryRecentInput,
  AiMemoryResolveProjectLinkInput,
  AiMemorySetProjectLinkInput,
  AiMemorySnapshot,
  AiMemoryUpdateConfigInput,
} from "./aiMemory.ts";
import {
  CodeGraphActionResult,
  CodeGraphCancelQueueInput,
  CodeGraphCancelQueueResult,
  CodeGraphCheckStatusInput,
  CodeGraphError,
  CodeGraphGetSnapshotInput,
  CodeGraphIndexInput,
  CodeGraphInstallBinaryInput,
  CodeGraphRemoveIndexInput,
  CodeGraphRemoveIndexResult,
  CodeGraphSnapshot,
  CodeGraphStatusEvent,
  CodeGraphSubscribeStatusInput,
  CodeGraphSyncInput,
  CodeGraphUpdateConfigInput,
} from "./codeGraph.ts";
import {
  CollabAddMemberInput,
  CollabBackupKeyExportResult,
  CollabConnectInput,
  CollabCreateInviteInput,
  CollabCreateInviteResult,
  CollabCreatePinInput,
  CollabCreateThreadInput,
  CollabInvite,
  CollabMember,
  CollabMessage,
  CollabPublishRevisionInput,
  CollabRestoreBackupKeyInput,
  CollabRealtimeEvent,
  CollabReplyPinInput,
  CollabRevision,
  CollabRpcError,
  CollabSendMessageInput,
  CollabSetPinStatusInput,
  CollabSetVerdictInput,
  CollabSpatialPin,
  CollabStatusSnapshot,
  CollabThreadDetail,
  CollabThreadSummary,
  CollabVerdict,
  StudioContextualDbInput,
  CollabHostStartInput,
  CollabHostStatus,
  StudioContextualDbResult,
} from "./collab.ts";
import {
  EmailConfigureInput,
  EmailDisconnectInput,
  EmailRpcError,
  EmailSetDefaultInput,
  EmailStatusSnapshot,
  EmailTestInput,
  EmailTestResult,
} from "./email.ts";
import {
  WakaTimeError,
  WakaTimeFlushResult,
  WakaTimeRecordHeartbeatInput,
  WakaTimeRefreshTodayInput,
  WakaTimeSnapshot,
  WakaTimeStatus,
  WakaTimeTestConnectionResult,
  WakaTimeUpdateConfigInput,
} from "./wakatime.ts";
import {
  AgentMcpServers,
  AgentToolsList,
  AgentToolsListError,
  AgentToolsListInput,
  McpServerProbeError,
  McpServerProbeInput,
  McpServerProbeResult,
} from "./agentTools.ts";
import {
  PluginCatalogItem,
  PluginsAddSkillInput,
  PluginsAddSourceInput,
  PluginsOverview,
  PluginsPluginActionInput,
  PluginsReadSkillInput,
  PluginsReadSkillResult,
  PluginsRemovedResult,
  PluginsRemoveSkillInput,
  PluginsServiceError,
  PluginsSetPluginSkillsModeInput,
  PluginsSetPluginSkillsModeResult,
  PluginsSetSkillModeInput,
  PluginsSetSkillModeResult,
  PluginsSourceIdInput,
  PluginsTogglePluginInput,
  PluginsToggleSkillInput,
  PluginsToggleSkillResult,
  PluginsUpdateSkillInput,
  PluginSkillEntry,
  PluginSourceSummary,
} from "./plugins.ts";
import {
  McpAppCallToolInput,
  McpAppCallToolResult,
  McpAppReadResourceInput,
  McpAppReadResourceResult,
  McpAppRequestError,
  McpAppToolInfo,
  McpAppToolInfoInput,
  McpAppUpdateModelContextInput,
} from "./mcpApps.ts";
import {
  PeerLink,
  PeerLinkClientPairingInput,
  PeerLinkLinkPairingInput,
  PeerLinkClientPairingResult,
  PeerLinkCreateInput,
  PeerLinkError,
  PeerLinkName,
  PeerLinkRemoveInput,
  PeerLinkRemoveResult,
  PeerLinkRequestAnswerInput,
  PeerLinkRequestError,
  ThreadHandoffError,
  PeerLinkSummary,
  PeerLinkThreadHistoryInput,
  PeerLinkSubscribeThreadInput,
  PeerLinkThreadItemInput,
  PeerLinkThreadReadError,
} from "./peerLink.ts";
import {
  ChatGptReconnectProfileInput,
  ChatGptReconnectProfile,
  ChatGptImportProfileInput,
  ChatGptHandoffInput,
  ChatGptHandoffState,
} from "./providerSetup.ts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { SecretSourceCheckResult } from "./settingsSecretValue.ts";
import { SecretReference } from "./secretReference.ts";
import {
  ProviderAuthCancelInput,
  ProviderAuthCompleteInput,
  ProviderAuthState,
  ProviderAuthStartInput,
  ProviderAuthRemoveMethodInput,
  ProviderAuthRespondInput,
  ProviderInstallCancelInput,
  ProviderInstallState,
  ProviderSetupError,
  ProviderSetupInput,
} from "./providerSetup.ts";

import {
  AcpRegistryAcceptUrlAuthInput,
  AcpRegistryAcceptUrlAuthResult,
  AcpRegistryDeleteSessionInput,
  AcpRegistryDeleteSessionResult,
  AcpRegistryDisableProviderInput,
  AcpRegistryDisableProviderResult,
  AcpRegistryImportSessionInput,
  AcpRegistryImportSessionResult,
  AcpRegistryListSessionsInput,
  AcpRegistryListSessionsResult,
  AcpRegistryListProvidersInput,
  AcpRegistryListProvidersResult,
  AcpRegistryLogoutInput,
  AcpRegistryLogoutResult,
  AcpRegistryManagedBinaryUninstallInput,
  AcpRegistryManagedBinaryUninstallResult,
  AcpRegistryOperationError,
  AcpRegistryPrepareInput,
  AcpRegistryPrepareResult,
  AcpRegistrySearchInput,
  AcpRegistrySearchResult,
  AcpRegistrySetProviderInput,
  AcpRegistrySetProviderResult,
} from "./acpRegistry.ts";
import { ExternalLauncherError, LaunchEditorInput } from "./editor.ts";
import {
  AuthAccessStreamError,
  AuthAccessStreamEvent,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { ClientActivityReportInput } from "./background.ts";
import {
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemBrowseError,
} from "./filesystem.ts";
import {
  WorkspaceFoldersError,
  TaskFolder,
  TaskFolderError,
  WorkspaceAddTaskFolderRepositoryInput,
  WorkspaceRemoveTaskFolderRepositoryInput,
  WorkspaceApproveLayoutCommandsInput,
  WorkspaceLayoutCommandsInput,
  WorkspaceLayoutCommandsResult,
  WorkspaceListFoldersInput,
  WorkspaceListFoldersResult,
  WorkspaceScanFoldersInput,
  WorkspaceScanFoldersResult,
  WorkspaceSubscribeTaskFoldersInput,
  WorkspaceTaskFolderInput,
  WorkspaceTaskFolderResult,
  WorkspaceTaskFoldersEvent,
} from "./workspaceFolders.ts";
import {
  AgentSessionImportInput,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionImportResult,
  AgentSessionScanInput,
  AgentSessionScanResult,
  AgentSessionScanError,
} from "./agentSessions.ts";
import {
  AssetAccessError,
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
  AttachmentUploadSigningKeyError,
} from "./assets.ts";
import {
  PersistChatAttachmentsError,
  PersistChatAttachmentsInput,
  PersistChatAttachmentsResult,
} from "./chatAttachment.ts";
import {
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetTurnDiffError,
} from "./checkpointDiff.ts";
import {
  WorktreeSetupCancelInput,
  WorktreeSetupCancelResult,
  WorktreeSetupStreamEvent,
  WorktreeSetupSubscribeInput,
} from "./worktreeSetup.ts";
import {
  GitActionProgressEvent,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
  GitCommandError,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  GitManagerServiceError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  VcsPullInput,
  GitPullRequestRefInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  VcsStatusInput,
  VcsBranchStatus,
  VcsStatusSubscriptionInput,
  VcsRefreshStatusResponse,
  VcsStatusStreamEvent,
} from "./git.ts";
import {
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewError,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
} from "./review.ts";
import { KeybindingsConfigError } from "./keybindings.ts";
import { OrchestrationSearchThreadsError } from "./threadSearch.ts";
import {
  ProviderMcpSignInCompleteInput,
  ProviderMcpSignInCompleteResult,
  ProviderMcpSignInError,
  ProviderMcpSignInStartInput,
  ProviderMcpSignInStartResult,
  McpGatewayServerInput,
  McpGatewaySignOutInput,
  McpGatewayServers,
  McpServerIcons,
  McpGatewaySignInCompleteInput,
  McpGatewaySignInStartResult,
  ProviderUploadFeedbackError,
  ProviderUploadFeedbackInput,
  ProviderUploadFeedbackResult,
} from "./provider.ts";
import { ProviderInstanceId, ProviderInstanceMutation } from "./providerInstance.ts";
import {
  IssueCandidates,
  IssueCandidatesInput,
  IssueCommentInput,
  IssueCommentsPage,
  IssueCommentsPageInput,
  IssueCreateInput,
  IssueCreateResult,
  IssueDetail,
  IssueLinkedThreadsResult,
  IssueDetailInput,
  IssueListInput,
  IssueListResult,
  IssueOperationError,
  IssueReactionInput,
  IssueScopeRef,
  IssueSetStateInput,
  IssueSummariesInput,
  IssueSummary,
  IssueTemplateList,
  IssueTrackerBindProjectInput,
  IssueTrackerConnectInput,
  IssueTrackerConnection,
  IssueTrackerConnectionError,
  IssueTrackerConnectionList,
  IssueUnavailableError,
  IssueUpdateInput,
  ThreadIssueKey,
} from "./issue.ts";
import {
  GuestShareCreateError,
  GuestShareCreateInput,
  GuestShareCreateResult,
} from "./guestShare.ts";
import { PullRequestReviewGuideResult } from "./pullRequestReviewGuide.ts";
import {
  PullRequestActionInput,
  PullRequestActivity,
  PullRequestChangeBreakdown,
  PullRequestCommentInput,
  PullRequestCommentUpdateInput,
  PullRequestDetail,
  PullRequestPreview,
  PullRequestChecks,
  PullRequestDiffFileContentsInput,
  PullRequestDiffFileContentsResult,
  PullRequestFilesViewedResult,
  PullRequestInvalidateInput,
  PullRequestRefreshSignal,
  PullRequestReportStateInput,
  PullRequestSubscribeRefreshesInput,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListStatsInput,
  PullRequestListStatsResult,
  PullRequestFilterOptions,
  PullRequestFilterOptionsInput,
  PullRequestOperationError,
  PullRequestReactionInput,
  PullRequestRef,
  PullRequestRoutingResult,
  PullRequestRoutingIdentityInput,
  PullRequestRoutingIdentityResult,
  PullRequestStack,
  PullRequestLinkedThreadsResult,
  PullRequestSummary,
  PullRequestReviewerCandidateList,
  PullRequestReviewerCandidatesInput,
  PullRequestReviewerRequestInput,
  PullRequestLabelCandidateList,
  PullRequestLabelChangeInput,
  PullRequestSetFilesViewedInput,
  PullRequestSubmitReviewInput,
  PullRequestThreadCommentsInput,
  PullRequestThreadCommentsResult,
  PullRequestThreadReplyInput,
  PullRequestThreadResolutionInput,
  PullRequestUnavailableError,
  PullRequestUpdateInput,
} from "./pullRequest.ts";
import {
  RelayClientInstallFailedError,
  RelayClientInstallProgressEventSchema,
  RelayClientStatusSchema,
} from "./relayClient.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationGetWorkflowScriptError,
  OrchestrationV2GetNativeChildWorkError,
  OrchestrationV2StopWorkflowError,
  OrchestrationV2ForceStopThreadError,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2CommandOutputError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2ThreadLaunchError,
} from "./orchestrationV2.ts";
import {
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectCreateFromThreadInput,
  ProjectCreateFromThreadResult,
  ProjectEnsureScratchResult,
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectSearchContentsError,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";
import {
  TerminalAttachInput,
  TerminalObserveInput,
  TerminalAttachStreamEvent,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalError,
  TerminalMetadataStreamEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "./terminal.ts";
import {
  DiscoveredLocalServerList,
  ConfiguredLocalServerUrls,
  HtmlPreviewTheme,
  PreviewCloseInput,
  PreviewError,
  PreviewEvent,
  PreviewListInput,
  PreviewListResult,
  PreviewClearProfileError,
  PreviewClearProfileInput,
  PreviewReportProfilesInput,
  PreviewStopLocalServerError,
  PreviewStopLocalServerInput,
  PreviewOpenInput,
  PreviewReportStatusInput,
  PreviewResizeInput,
  PreviewAdjustInput,
  PreviewSessionSnapshot,
} from "./preview.ts";
import {
  DeviceActionInput,
  DeviceCloseInput,
  DeviceConfigureInput,
  DeviceCreateInput,
  DeviceCreateOptions,
  DeviceCreateOptionsInput,
  DeviceDetail,
  DeviceDetailInput,
  DeviceError,
  DeviceListInput,
  DeviceRemoveInput,
  DeviceSummary,
  SshDeviceHostConfig,
  DeviceEasAccount,
  DeviceEasAccountError,
  DeviceEasAccountInput,
  DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  DeviceSimlockIdentityInput,
  DeviceHostSummary,
  DeviceOpenInput,
  DeviceServiceState,
  DeviceSession,
  DeviceShutdownInput,
} from "./device.ts";
import {
  ServerConfigStreamEvent,
  DesktopUpdateCommitInput,
  OtlpEndpointCheckInput,
  ServerPrepareTriageError,
  ServerPrepareTriageInput,
  ServerPrepareTriageResult,
  OtlpEndpointCheckResult,
  ServerConfig,
  ServerProviderUpdateError,
  ServerProviderUpdateInput,
  ServerLifecycleStreamEvent,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerProviderUpdatedPayload,
  ProviderRuntimeModeLimitsInput,
  ProviderRuntimeModeLimitsResult,
  ServerSelfUpdateError,
  ServerNpmRelease,
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  ServerSelfUpdateInput,
  ServerSelfUpdateProgressEvent,
  ServerSelfUpdateResult,
  ServerTraceDiagnosticsResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import {
  HostResourcesSnapshot,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "./resourceTelemetry.ts";
import {
  UsageLimitSourceError,
  ProviderConsumeResetCreditInput,
  ProviderConsumeResetCreditResult,
} from "./providerUsageLimits.ts";
import { UsagePricing, UsageReadError, UsageSummary, UsageSummaryInput } from "./usage.ts";
import {
  TelemetryActionDetailInput,
  TelemetryActionDetailResult,
  TelemetryActionsSearchInput,
  TelemetryActionsSearchResult,
  TelemetryCostInput,
  TelemetryCostResult,
  TelemetryExportAtelInput,
  TelemetryExportAtelLocalInput,
  TelemetryExportAtelLocalResult,
  TelemetryExportAtelResult,
  TelemetryOverviewInput,
  TelemetryOverviewResult,
  TelemetryRpcError,
  TelemetryScopeCreateInput,
  TelemetryScopeGetInput,
  TelemetryScopeListInput,
  TelemetryScopeListResult,
  TelemetryScopeReportResult,
  TelemetryScopeSummary,
  TelemetrySessionTimelineInput,
  TelemetrySessionTimelineResult,
} from "./telemetry.ts";
import {
  StorageCleanupReport,
  DatabaseReclaimError,
  DatabaseStorageStatus,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsUpdateResult,
  ClientServerSettingsPatch,
  ListTextGeneratorModelsInput,
  ListTextGeneratorModelsResult,
  TextGeneratorError,
} from "./settings.ts";
import {
  WorkflowAnswerInput,
  WorkflowRequestError,
  WorkflowDefinitionChangeResult,
  WorkflowDefinitionDeleteInput,
  WorkflowDefinitionFiles,
  WorkflowDefinitionGetInput,
  WorkflowDefinitionSaveInput,
  WorkflowRunCancelInput,
  WorkflowRunDetail,
  WorkflowRunGetInput,
  WorkflowRunResumeInput,
  WorkflowRunsAbout,
  WorkflowRunsAboutInput,
  WorkflowCounts,
  WorkflowRunsUpdate,
  WorkflowRunsSubscribeInput,
} from "./workflow.ts";
import {
  ScheduledTaskDeleteInput,
  ScheduledTaskDeleteResult,
  ScheduledTaskError,
  ScheduledTaskListInput,
  ScheduledTaskListResult,
  ScheduledTaskRunNowInput,
  ScheduledTaskRotateWebhookTokenInput,
  ScheduledTaskListWebhookDeliveriesInput,
  ScheduledTaskListWebhookDeliveriesResult,
  ScheduledTaskGetWebhookDeliveryInput,
  ScheduledTaskGetWebhookDeliveryResult,
  ScheduledTaskRunNowResult,
  ScheduledTaskSetEnabledInput,
  ScheduledTaskUpsertInput,
  ScheduledTaskMutationResult,
} from "./scheduledTask.ts";
import { SecretRequestAnswerInput, SecretRequestError } from "./secretRequest.ts";
import {
  AgentFeedbackAnswerInput,
  AgentFeedbackClearInput,
  AgentFeedbackClearResult,
  AgentFeedbackListInput,
  AgentFeedbackListResult,
  AgentFeedbackLogError,
  AgentFeedbackRequestError,
} from "./agentFeedback.ts";
import {
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneListEvent,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneSubscribeInput,
} from "./projectClone.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlDiscoveryResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
  SourceControlAppAccess,
  SourceControlAppAccessInput,
  SourceControlStarredInput,
  SourceControlSignInError,
  SourceControlSignInInput,
  SourceControlSignInPrompt,
  SourceControlSignInResult,
} from "./sourceControl.ts";
import { VcsError } from "./vcs.ts";
import { Project, ProjectMutation, ProjectMutationError } from "./project.ts";
import {
  VaultCancelPasskeyRegistrationInput,
  VaultCheckShieldPathInput,
  VaultCheckShieldPathResult,
  VaultCreateGrantInput,
  VaultDeleteApiKeyInput,
  VaultDeleteCliProfileInput,
  VaultDeletePasskeyInput,
  VaultDeleteSecretInput,
  VaultDeleteWebCredentialInput,
  VaultExecuteHttpInput,
  VaultExecuteHttpResult,
  VaultExecuteSudoInput,
  VaultExecuteSudoResult,
  VaultGetSnapshotInput,
  VaultGrant,
  VaultImportDotEnvInput,
  VaultImportDotEnvResult,
  VaultListAuditInput,
  VaultListAuditResult,
  VaultOperationError,
  VaultPasskeyMetadata,
  VaultPasskeyRegistrationSession,
  VaultRespondSsoChallengeInput,
  VaultRevealSecretInput,
  VaultRevealSecretResult,
  VaultRevokeGrantInput,
  VaultRevokePasskeyInput,
  VaultRotateKeyInput,
  VaultRotateKeyResult,
  VaultRunCliInput,
  VaultRunCommandResult,
  VaultRunWithSecretsInput,
  VaultSetSudoPasswordInput,
  VaultShieldConfig,
  VaultSnapshot,
  VaultSsoChallenge,
  VaultSsoChallengeStreamEvent,
  VaultDiscoverLocalClisInput,
  VaultDiscoverLocalClisResult,
  VaultPreviewTotpCodeInput,
  VaultPreviewTotpCodeResult,
  VaultStartCliSsoLoginInput,
  VaultStartPasskeyRegistrationInput,
  VaultSubscribeSsoChallengesInput,
  VaultSudoConfig,
  VaultUpdateShieldConfigInput,
  VaultUpdateSudoConfigInput,
  VaultUpsertApiKeyInput,
  VaultUpsertCliProfileInput,
  VaultUpsertSecretInput,
  VaultUpsertWebCredentialInput,
  VaultWebCredentialMetadata,
  VaultSecretMetadata,
  VaultApiKeyMetadata,
  VaultCliProfileMetadata,
} from "./vault.ts";
import {
  SealedAuditBundle,
  SealedAuditVerification,
  SecurityExportAuditLogInput,
  SecurityGetAuditLogInput,
  SecurityGetAuditLogResult,
  SecurityVerifyAuditLogInput,
} from "./security.ts";

export const WS_METHODS = {
  projectsListEntries: "projects.listEntries",
  projectsListIgnoredFiles: "projects.listIgnoredFiles",
  projectsReadFile: "projects.readFile",
  projectsSearchContents: "projects.searchContents",
  projectsSearchEntries: "projects.searchEntries",
  projectsWriteFile: "projects.writeFile",
  projectsMutate: "projects.mutate",
  projectsEnsureScratch: "projects.ensureScratch",
  projectsCreateNew: "projects.createNew",
  projectsCreateFromThread: "projects.createFromThread",
  threadsMoveWorkspace: "threads.moveWorkspace",

  shellOpenInEditor: "shell.openInEditor",

  filesystemBrowse: "filesystem.browse",
  workspaceListFolders: "workspace.listFolders",
  workspaceScanFolders: "workspace.scanFolders",
  workspaceTaskFolder: "workspace.taskFolder",
  workspaceSubscribeTaskFolders: "workspace.subscribeTaskFolders",
  workspaceAddTaskFolderRepository: "workspace.addTaskFolderRepository",
  workspaceRemoveTaskFolderRepository: "workspace.removeTaskFolderRepository",
  workspaceLayoutCommands: "workspace.layoutCommands",
  workspaceApproveLayoutCommands: "workspace.approveLayoutCommands",
  filesystemGetMetadata: "filesystem.getMetadata",
  agentSessionsScan: "agentSessions.scan",
  agentSessionsImport: "agentSessions.import",
  assetsCreateUrl: "assets.createUrl",
  assetsPersistChatAttachments: "assets.persistChatAttachments",
  attachmentsCreateUploadUrl: "attachments.createUploadUrl",
  attachmentsDelete: "attachments.delete",

  mcpAppsCallTool: "mcpApps.callTool",
  mcpAppsToolInfo: "mcpApps.toolInfo",
  mcpAppsReadResource: "mcpApps.readResource",
  mcpAppsUpdateModelContext: "mcpApps.updateModelContext",

  providerUploadFeedback: "provider.uploadFeedback",
  providerMcpSignInStart: "provider.mcpSignIn.start",
  mcpGatewayServers: "mcpGateway.servers",
  mcpServerIcons: "mcpGateway.serverIcons",
  mcpGatewaySignInStart: "mcpGateway.signIn.start",
  mcpGatewaySignInComplete: "mcpGateway.signIn.complete",
  mcpGatewaySignOut: "mcpGateway.signOut",
  providerMcpSignInComplete: "provider.mcpSignIn.complete",
  providerAuthStart: "provider.auth.start",
  providerConsumeResetCredit: "provider.consumeResetCredit",
  providerAuthComplete: "provider.auth.complete",
  chatGptReconnectProfile: "provider.chatgpt.reconnect-profile",
  chatGptImportProfile: "provider.chatgpt.import-profile",
  chatGptHandoffSubscribe: "provider.chatgpt.handoff.subscribe",
  providerAuthRespond: "provider.auth.respond",
  providerAuthCancel: "provider.auth.cancel",
  providerAuthRemoveMethod: "provider.auth.removeMethod",
  providerAuthLogout: "provider.auth.logout",
  providerAuthSubscribe: "provider.auth.subscribe",
  providerInstallStart: "provider.install.start",
  providerInstallCancel: "provider.install.cancel",
  providerInstallSubscribe: "provider.install.subscribe",
  providerInstallRemove: "provider.install.remove",

  vcsPull: "vcs.pull",
  vcsRefreshStatus: "vcs.refreshStatus",
  vcsListRefs: "vcs.listRefs",
  vcsCreateWorktree: "vcs.createWorktree",
  vcsRemoveWorktree: "vcs.removeWorktree",
  vcsCreateRef: "vcs.createRef",
  vcsSwitchRef: "vcs.switchRef",
  vcsInit: "vcs.init",

  gitRunStackedAction: "git.runStackedAction",
  gitResolvePullRequest: "git.resolvePullRequest",
  gitPreparePullRequestThread: "git.preparePullRequestThread",

  reviewGetBranchCommits: "review.getBranchCommits",
  reviewGetDiffPreview: "review.getDiffPreview",
  reviewGetDiffFileContents: "review.getDiffFileContents",

  terminalOpen: "terminal.open",
  terminalAttach: "terminal.attach",
  terminalObserve: "terminal.observe",
  terminalWrite: "terminal.write",
  terminalResize: "terminal.resize",
  terminalClear: "terminal.clear",
  terminalClose: "terminal.close",

  previewOpen: "preview.open",
  previewResize: "preview.resize",
  previewAdjust: "preview.adjust",
  previewClose: "preview.close",
  previewList: "preview.list",
  previewClearProfile: "preview.clearProfile",
  previewReportProfiles: "preview.reportProfiles",
  previewReportStatus: "preview.reportStatus",
  previewStopLocalServer: "preview.stopLocalServer",

  deviceConfigure: "device.configure",
  deviceList: "device.list",
  deviceTestHost: "device.testHost",
  deviceEasAccount: "device.easAccount",
  deviceSimlockIdentity: "device.simlockIdentity",
  deviceOpen: "device.open",
  deviceClose: "device.close",
  deviceShutdown: "device.shutdown",
  deviceCreateOptions: "device.createOptions",
  deviceCreate: "device.create",
  deviceRemove: "device.remove",
  deviceDetail: "device.detail",
  deviceAction: "device.action",

  serverProbe: "server.probe",
  serverGetConfig: "server.getConfig",
  serverGetNpmRelease: "server.getNpmRelease",
  serverRefreshProviders: "server.refreshProviders",
  toolsList: "tools.list",
  toolsAgentMcpServers: "tools.agentMcpServers",
  mcpServerProbe: "mcp.probeServer",
  pluginsOverview: "plugins.overview",
  pluginsAddSource: "plugins.addSource",
  pluginsSyncSource: "plugins.syncSource",
  pluginsRemoveSource: "plugins.removeSource",
  pluginsInstall: "plugins.install",
  pluginsUninstall: "plugins.uninstall",
  pluginsToggle: "plugins.toggle",
  pluginsAddSkill: "plugins.addSkill",
  pluginsUpdateSkill: "plugins.updateSkill",
  pluginsRemoveSkill: "plugins.removeSkill",
  pluginsToggleSkill: "plugins.toggleSkill",
  pluginsSetSkillMode: "plugins.setSkillMode",
  pluginsSetPluginSkillsMode: "plugins.setPluginSkillsMode",
  pluginsReadSkill: "plugins.readSkill",
  serverGetProviderRuntimeModeLimits: "server.getProviderRuntimeModeLimits",
  serverUpdateProvider: "server.updateProvider",
  serverUpdateServer: "server.updateServer",
  serverUpdateServerWithProgress: "server.updateServerWithProgress",
  serverCommitDesktopUpdate: "server.commitDesktopUpdate",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverRemoveKeybinding: "server.removeKeybinding",
  serverRunStorageCleanup: "server.runStorageCleanup",
  serverGetStorageCleanupReport: "server.getStorageCleanupReport",
  serverGetDatabaseStorage: "server.getDatabaseStorage",
  serverReclaimDatabaseSpace: "server.reclaimDatabaseSpace",
  peerLinksList: "peerLinks.list",
  peerLinksNames: "peerLinks.names",
  threadHandoffOptions: "threadHandoff.options",
  threadHandoffStart: "threadHandoff.start",
  threadHandoffCancel: "threadHandoff.cancel",
  threadHandoffAdopt: "threadHandoff.adopt",
  peerLinksLink: "peerLinks.link",
  peerLinksUnlink: "peerLinks.unlink",
  peerLinksAnswerRequest: "peerLinks.answerRequest",
  peerLinksSubscribeThread: "peerLinks.subscribeThread",
  peerLinksThreadHistoryPage: "peerLinks.threadHistoryPage",
  peerLinksThreadItem: "peerLinks.threadItem",
  peerLinksPairClient: "peerLinks.pairClient",
  peerLinksPairLink: "peerLinks.pairLink",
  serverGetSettings: "server.getSettings",
  serverUpdateSettings: "server.updateSettings",
  serverDiscoverSourceControl: "server.discoverSourceControl",
  serverCheckSecretSource: "server.checkSecretSource",
  vaultGetSnapshot: "vault.getSnapshot",
  vaultUpsertSecret: "vault.upsertSecret",
  vaultDeleteSecret: "vault.deleteSecret",
  vaultRevealSecret: "vault.revealSecret",
  vaultImportDotEnv: "vault.importDotEnv",
  vaultUpsertApiKey: "vault.upsertApiKey",
  vaultDeleteApiKey: "vault.deleteApiKey",
  vaultExecuteHttp: "vault.executeHttp",
  vaultUpsertCliProfile: "vault.upsertCliProfile",
  vaultDeleteCliProfile: "vault.deleteCliProfile",
  vaultRunCli: "vault.runCli",
  vaultRunWithSecrets: "vault.runWithSecrets",
  vaultUpdateShieldConfig: "vault.updateShieldConfig",
  vaultCheckShieldPath: "vault.checkShieldPath",
  vaultUpdateSudoConfig: "vault.updateSudoConfig",
  vaultSetSudoPassword: "vault.setSudoPassword",
  vaultExecuteSudo: "vault.executeSudo",
  vaultCreateGrant: "vault.createGrant",
  vaultRevokeGrant: "vault.revokeGrant",
  vaultListAudit: "vault.listAudit",
  vaultRotateKey: "vault.rotateKey",
  vaultUpsertWebCredential: "vault.upsertWebCredential",
  vaultDeleteWebCredential: "vault.deleteWebCredential",
  vaultStartPasskeyRegistration: "vault.startPasskeyRegistration",
  vaultCancelPasskeyRegistration: "vault.cancelPasskeyRegistration",
  vaultRevokePasskey: "vault.revokePasskey",
  vaultDeletePasskey: "vault.deletePasskey",
  vaultSubscribeSsoChallenges: "vault.subscribeSsoChallenges",
  vaultRespondSsoChallenge: "vault.respondSsoChallenge",
  vaultStartCliSsoLogin: "vault.startCliSsoLogin",
  vaultDiscoverLocalClis: "vault.discoverLocalClis",
  vaultPreviewTotpCode: "vault.previewTotpCode",
  securityGetAuditLog: "security.getAuditLog",
  securityVerifyAuditLog: "security.verifyAuditLog",
  securityExportAuditLog: "security.exportAuditLog",
  policyGetSnapshot: "policy.getSnapshot",
  policyUpsertRule: "policy.upsertRule",
  policyDeleteRule: "policy.deleteRule",
  policyUpdatePeerGuard: "policy.updatePeerGuard",
  policyEvaluateAction: "policy.evaluateAction",
  policyDecideApproval: "policy.decideApproval",
  policyCheckGuardHook: "policy.checkGuardHook",
  policyInstallGuardHook: "policy.installGuardHook",
  policyUninstallGuardHook: "policy.uninstallGuardHook",
  globalRulesGetSnapshot: "globalRules.getSnapshot",
  globalRulesSaveContent: "globalRules.saveContent",
  globalRulesSyncTargets: "globalRules.syncTargets",
  globalRulesUpdatePreferences: "globalRules.updatePreferences",
  globalRulesRestoreBackup: "globalRules.restoreBackup",
  hooksWorkflowsGetSnapshot: "hooksWorkflows.getSnapshot",
  hooksWorkflowsUpsertHook: "hooksWorkflows.upsertHook",
  hooksWorkflowsDeleteHook: "hooksWorkflows.deleteHook",
  hooksWorkflowsToggleAntigravityGroup: "hooksWorkflows.toggleAntigravityGroup",
  hooksWorkflowsReadWorkflow: "hooksWorkflows.readWorkflow",
  hooksWorkflowsSaveWorkflow: "hooksWorkflows.saveWorkflow",
  hooksWorkflowsDeleteWorkflow: "hooksWorkflows.deleteWorkflow",
  hooksWorkflowsSyncBuiltinGuards: "hooksWorkflows.syncBuiltinGuards",
  aiMemoryGetSnapshot: "aiMemory.getSnapshot",
  aiMemoryUpdateConfig: "aiMemory.updateConfig",
  aiMemoryTestConnection: "aiMemory.testConnection",
  aiMemorySetProjectLink: "aiMemory.setProjectLink",
  aiMemoryResolveProjectLink: "aiMemory.resolveProjectLink",
  aiMemoryQuery: "aiMemory.query",
  aiMemoryRecent: "aiMemory.recent",
  aiMemoryReadPage: "aiMemory.readPage",
  codeGraphGetSnapshot: "codeGraph.getSnapshot",
  codeGraphUpdateConfig: "codeGraph.updateConfig",
  codeGraphCheckStatus: "codeGraph.checkStatus",
  codeGraphInstallBinary: "codeGraph.installBinary",
  codeGraphIndex: "codeGraph.index",
  codeGraphSync: "codeGraph.sync",
  codeGraphCancelQueue: "codeGraph.cancelQueue",
  codeGraphRemoveIndex: "codeGraph.removeIndex",
  codeGraphSubscribeStatus: "codeGraph.subscribeStatus",
  wakatimeGetSnapshot: "wakatime.getSnapshot",
  wakatimeUpdateConfig: "wakatime.updateConfig",
  wakatimeTestConnection: "wakatime.testConnection",
  wakatimeRecordHeartbeat: "wakatime.recordHeartbeat",
  wakatimeFlushQueue: "wakatime.flushQueue",
  wakatimeRefreshToday: "wakatime.refreshToday",
  collabStatus: "collab.status",
  collabConnect: "collab.connect",
  collabDisconnect: "collab.disconnect",
  collabExportBackupKey: "collab.exportBackupKey",
  collabRestoreBackupKey: "collab.restoreBackupKey",
  collabListMembers: "collab.listMembers",
  collabCreateInvite: "collab.createInvite",
  collabListInvites: "collab.listInvites",
  collabRevokeInvite: "collab.revokeInvite",
  collabRevokeMember: "collab.revokeMember",
  collabListThreads: "collab.listThreads",
  collabCreateThread: "collab.createThread",
  collabAddMember: "collab.addMember",
  collabGetThread: "collab.getThread",
  collabPublishRevision: "collab.publishRevision",
  collabSendMessage: "collab.sendMessage",
  collabCreatePin: "collab.createPin",
  collabReplyPin: "collab.replyPin",
  collabSetPinStatus: "collab.setPinStatus",
  collabSetVerdict: "collab.setVerdict",
  collabHostStatus: "collab.hostStatus",
  collabHostStart: "collab.hostStart",
  collabHostStop: "collab.hostStop",
  collabSubscribe: "collab.subscribe",
  emailStatus: "email.status",
  emailConfigure: "email.configure",
  emailTest: "email.test",
  emailDisconnect: "email.disconnect",
  emailSetDefault: "email.setDefault",
  studioContextualDb: "studio.contextualDb",
  serverSearchAcpRegistry: "server.searchAcpRegistry",
  serverPrepareAcpRegistryAgent: "server.prepareAcpRegistryAgent",
  serverUninstallAcpRegistryManagedBinary: "server.uninstallAcpRegistryManagedBinary",
  serverAcceptAcpRegistryUrlAuth: "server.acceptAcpRegistryUrlAuth",
  serverListAcpRegistrySessions: "server.listAcpRegistrySessions",
  serverImportAcpRegistrySession: "server.importAcpRegistrySession",
  serverDeleteAcpRegistrySession: "server.deleteAcpRegistrySession",
  serverListAcpRegistryProviders: "server.listAcpRegistryProviders",
  serverSetAcpRegistryProvider: "server.setAcpRegistryProvider",
  serverDisableAcpRegistryProvider: "server.disableAcpRegistryProvider",
  serverLogoutAcpRegistry: "server.logoutAcpRegistry",
  serverGetTraceDiagnostics: "server.getTraceDiagnostics",
  serverGetProcessDiagnostics: "server.getProcessDiagnostics",
  serverGetHostResources: "server.getHostResources",
  serverGetProcessResourceHistory: "server.getProcessResourceHistory",
  serverGetResourceTelemetryHistory: "server.getResourceTelemetryHistory",
  serverRetryResourceTelemetry: "server.retryResourceTelemetry",
  serverCheckOtlpEndpoint: "server.checkOtlpEndpoint",
  serverListTextGeneratorModels: "server.listTextGeneratorModels",
  serverPrepareTriage: "server.prepareTriage",
  serverSignalProcess: "server.signalProcess",
  serverReportClientActivity: "server.reportClientActivity",
  serverGetUsageSummary: "server.getUsageSummary",
  serverRefreshUsageRates: "server.refreshUsageRates",
  serverTelemetryOverview: "server.telemetryOverview",
  serverTelemetrySearchActions: "server.telemetrySearchActions",
  serverTelemetryActionDetail: "server.telemetryActionDetail",
  serverTelemetrySessionTimeline: "server.telemetrySessionTimeline",
  serverTelemetryCost: "server.telemetryCost",
  serverTelemetryListScopes: "server.telemetryListScopes",
  serverTelemetryCreateScope: "server.telemetryCreateScope",
  serverTelemetryScopeReport: "server.telemetryScopeReport",
  serverTelemetryExportAtel: "server.telemetryExportAtel",
  serverTelemetryExportAtelLocal: "server.telemetryExportAtelLocal",

  workflowsSubscribe: "workflows.subscribe",
  workflowsCounts: "workflows.counts",
  workflowsGet: "workflows.get",
  workflowsAbout: "workflows.about",
  workflowsAnswer: "workflows.answer",
  workflowsResume: "workflows.resume",
  workflowsCancel: "workflows.cancel",
  workflowsGetDefinition: "workflows.getDefinition",
  workflowsSaveDefinition: "workflows.saveDefinition",
  workflowsDeleteDefinition: "workflows.deleteDefinition",

  scheduledTasksSubscribe: "scheduledTasks.subscribe",
  scheduledTasksUpsert: "scheduledTasks.upsert",
  scheduledTasksSetEnabled: "scheduledTasks.setEnabled",
  scheduledTasksDelete: "scheduledTasks.delete",
  scheduledTasksRunNow: "scheduledTasks.runNow",
  scheduledTasksRotateWebhookToken: "scheduledTasks.rotateWebhookToken",
  secretsAnswerRequest: "secrets.answerRequest",
  agentFeedbackAnswerRequest: "agentFeedback.answerRequest",
  agentFeedbackList: "agentFeedback.list",
  agentFeedbackClear: "agentFeedback.clear",
  guestShareCreate: "guestShare.create",
  scheduledTasksListWebhookDeliveries: "scheduledTasks.listWebhookDeliveries",
  scheduledTasksGetWebhookDelivery: "scheduledTasks.getWebhookDelivery",

  cloudGetRelayClientStatus: "cloud.getRelayClientStatus",
  cloudInstallRelayClient: "cloud.installRelayClient",

  pullRequestsList: "pullRequests.list",
  pullRequestsListStats: "pullRequests.listStats",
  pullRequestsFilterOptions: "pullRequests.filterOptions",
  pullRequestsSummary: "pullRequests.summary",
  pullRequestsRouting: "pullRequests.routing",
  pullRequestsRoutingIdentity: "pullRequests.routingIdentity",
  pullRequestsStack: "pullRequests.stack",
  pullRequestsLinkedThreads: "pullRequests.linkedThreads",
  pullRequestsDetail: "pullRequests.detail",
  pullRequestsPreview: "pullRequests.preview",
  pullRequestsChecks: "pullRequests.checks",
  pullRequestsActivity: "pullRequests.activity",
  pullRequestsReviewGuide: "pullRequests.reviewGuide",
  pullRequestsGenerateReviewGuide: "pullRequests.generateReviewGuide",
  pullRequestsThreadComments: "pullRequests.threadComments",
  pullRequestsDiffFileContents: "pullRequests.diffFileContents",
  pullRequestsFilesViewed: "pullRequests.filesViewed",
  pullRequestsChangeBreakdown: "pullRequests.changeBreakdown",
  pullRequestsSetFilesViewed: "pullRequests.setFilesViewed",
  pullRequestsRunAction: "pullRequests.runAction",
  pullRequestsUpdate: "pullRequests.update",
  pullRequestsComment: "pullRequests.comment",
  pullRequestsUpdateComment: "pullRequests.updateComment",
  pullRequestsSubmitReview: "pullRequests.submitReview",
  pullRequestsReplyToThread: "pullRequests.replyToThread",
  pullRequestsSetThreadResolution: "pullRequests.setThreadResolution",
  pullRequestsSetReaction: "pullRequests.setReaction",
  pullRequestsInvalidate: "pullRequests.invalidate",
  pullRequestsReportState: "pullRequests.reportState",
  pullRequestsSubscribeRefreshes: "pullRequests.subscribeRefreshes",
  pullRequestsSubscribeLinkedThreadRefreshes: "pullRequests.subscribeLinkedThreadRefreshes",
  pullRequestsReviewerCandidates: "pullRequests.reviewerCandidates",
  pullRequestsRequestReviewers: "pullRequests.requestReviewers",
  pullRequestsLabelCandidates: "pullRequests.labelCandidates",
  pullRequestsSetLabels: "pullRequests.setLabels",

  // Issue tracking methods
  issuesList: "issues.list",
  issuesDetail: "issues.detail",
  issuesSummaries: "issues.summaries",
  issuesComments: "issues.comments",
  issuesTemplates: "issues.templates",
  issuesCandidates: "issues.candidates",
  issuesCreate: "issues.create",
  issuesComment: "issues.comment",
  issuesUpdate: "issues.update",
  issuesSetState: "issues.setState",
  issuesReact: "issues.react",
  issuesLinkedThreads: "issues.linkedThreads",
  issueTrackersList: "issueTrackers.list",
  issueTrackersConnect: "issueTrackers.connect",
  issueTrackersBindProject: "issueTrackers.bindProject",

  sourceControlLookupRepository: "sourceControl.lookupRepository",
  sourceControlCloneRepository: "sourceControl.cloneRepository",
  sourceControlPublishRepository: "sourceControl.publishRepository",
  sourceControlSignInStart: "sourceControl.signInStart",
  sourceControlSignInWait: "sourceControl.signInWait",
  sourceControlSignInCancel: "sourceControl.signInCancel",
  sourceControlAppAccess: "sourceControl.appAccess",
  sourceControlStarred: "sourceControl.starred",
  sourceControlStar: "sourceControl.star",
  projectCloneStart: "projectClone.start",
  projectCloneCancel: "projectClone.cancel",
  projectCloneRetry: "projectClone.retry",
  subscribeProjectClones: "subscribeProjectClones",

  subscribeVcsStatus: "subscribeVcsStatus",
  subscribeVcsBranch: "subscribeVcsBranch",
  vcsRefreshBranch: "vcs.refreshBranch",
  subscribeWorktreeSetup: "subscribeWorktreeSetup",
  worktreeSetupCancel: "worktreeSetup.cancel",
  subscribeTerminalMetadata: "subscribeTerminalMetadata",
  subscribePreviewEvents: "subscribePreviewEvents",
  subscribeHtmlPreviewTheme: "subscribeHtmlPreviewTheme",
  subscribeDiscoveredLocalServers: "subscribeDiscoveredLocalServers",
  subscribeDeviceState: "subscribeDeviceState",
  subscribeServerConfig: "subscribeServerConfig",
  subscribeServerLifecycle: "subscribeServerLifecycle",
  subscribeAuthAccess: "subscribeAuthAccess",
  subscribeResourceTelemetry: "subscribeResourceTelemetry",
} as const;

const WsServerUpsertKeybindingRpc = Rpc.make(WS_METHODS.serverUpsertKeybinding, {
  payload: ServerUpsertKeybindingInput,
  success: ServerUpsertKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

const WsServerRemoveKeybindingRpc = Rpc.make(WS_METHODS.serverRemoveKeybinding, {
  payload: ServerRemoveKeybindingInput,
  success: ServerRemoveKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

const WsServerProbeRpc = Rpc.make(WS_METHODS.serverProbe, {
  payload: Schema.Struct({}),
  success: Schema.Struct({
    serverTime: Schema.optionalKey(IsoDateTime),
  }),
  error: EnvironmentAuthorizationError,
});

const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    instanceId: Schema.optional(ProviderInstanceId),
    cwd: Schema.optional(TrimmedNonEmptyString),
    fresh: Schema.optional(Schema.Boolean),
    /** Bypass model caches; explicit rediscovery may open sessions, background refreshes must not. */
    refreshModels: Schema.optional(Schema.Boolean),
    /**
     * A model picker opened: refetch a model manifest older than a few minutes and probe providers
     * only when it changed. The other fields are ignored and the config stream carries the result.
     */
    modelCatalogOnly: Schema.optional(Schema.Boolean),
    /**
     * Usage limits view refreshed: refresh usage limit sources and provider usage limits in
     * parallel without full provider health checks, PATH/maintenance lookups, or model discovery.
     * The config stream carries the result. Set `fresh` only for a user's refresh, so providers
     * that read limits at most once per interval, such as Antigravity, read again now.
     */
    limitsOnly: Schema.optional(Schema.Boolean),
    /** Read secret references again; unlocking a vault can prompt on the host, so only explicit user refreshes ask. */
    reloadSecrets: Schema.optional(Schema.Boolean),
    /**
     * Reply without snapshots, or with only the requested instance's cwd snapshot. Snapshots then
     * reach the client only through these replies, so another client's scan shows on its next
     * refresh, at most one TTL later.
     */
    workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
    /** As on `subscribeServerConfig`: add /usage-limits to the replied snapshot. */
    usageLimitsCommand: Schema.optional(Schema.Boolean),
    /** As on `subscribeServerConfig`: a failed cwd scan replies with the machine catalog as a pending snapshot. */
    providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
    /**
     * Reply with no providers; the config stream carries the result. For callers that only wait
     * for the refresh. Ignored with `instanceId` and `cwd`, whose reply is the snapshot.
     */
    omitProviders: Schema.optional(Schema.Boolean),
    /**
     * With `providerCatalogsOnDemand`, a cwd reply also carries the machine slash command names
     * and skills with their `catalogDigest`. Sent by a client whose held lists are not current.
     */
    machineCatalog: Schema.optional(Schema.Boolean),
  }),
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([EnvironmentAuthorizationError, ProviderSetupError]),
});

const WsServerGetProviderRuntimeModeLimitsRpc = Rpc.make(
  WS_METHODS.serverGetProviderRuntimeModeLimits,
  {
    payload: ProviderRuntimeModeLimitsInput,
    success: ProviderRuntimeModeLimitsResult,
    error: EnvironmentAuthorizationError,
  },
);

const WsServerUpdateProviderRpc = Rpc.make(WS_METHODS.serverUpdateProvider, {
  payload: ServerProviderUpdateInput,
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([ServerProviderUpdateError, EnvironmentAuthorizationError]),
});

const ProviderSetupRpcError = Schema.Union([ProviderSetupError, EnvironmentAuthorizationError]);

const WsProviderConsumeResetCreditRpc = Rpc.make(WS_METHODS.providerConsumeResetCredit, {
  payload: ProviderConsumeResetCreditInput,
  success: ProviderConsumeResetCreditResult,
  error: Schema.Union([ProviderSetupError, UsageLimitSourceError, EnvironmentAuthorizationError]),
});

const WsProviderAuthStartRpc = Rpc.make(WS_METHODS.providerAuthStart, {
  payload: ProviderAuthStartInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthRespondRpc = Rpc.make(WS_METHODS.providerAuthRespond, {
  payload: ProviderAuthRespondInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthCompleteRpc = Rpc.make(WS_METHODS.providerAuthComplete, {
  payload: ProviderAuthCompleteInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsChatGptReconnectProfileRpc = Rpc.make(WS_METHODS.chatGptReconnectProfile, {
  payload: ChatGptReconnectProfileInput,
  success: Schema.NullOr(ChatGptReconnectProfile),
  error: ProviderSetupRpcError,
});
const WsChatGptImportProfileRpc = Rpc.make(WS_METHODS.chatGptImportProfile, {
  payload: ChatGptImportProfileInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});
const WsChatGptHandoffSubscribeRpc = Rpc.make(WS_METHODS.chatGptHandoffSubscribe, {
  payload: ChatGptHandoffInput,
  success: ChatGptHandoffState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderAuthCancelRpc = Rpc.make(WS_METHODS.providerAuthCancel, {
  payload: ProviderAuthCancelInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthRemoveMethodRpc = Rpc.make(WS_METHODS.providerAuthRemoveMethod, {
  payload: ProviderAuthRemoveMethodInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthLogoutRpc = Rpc.make(WS_METHODS.providerAuthLogout, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthSubscribeRpc = Rpc.make(WS_METHODS.providerAuthSubscribe, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderInstallStartRpc = Rpc.make(WS_METHODS.providerInstallStart, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsProviderInstallCancelRpc = Rpc.make(WS_METHODS.providerInstallCancel, {
  payload: ProviderInstallCancelInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsProviderInstallSubscribeRpc = Rpc.make(WS_METHODS.providerInstallSubscribe, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsProviderInstallRemoveRpc = Rpc.make(WS_METHODS.providerInstallRemove, {
  payload: ProviderSetupInput,
  success: ProviderInstallState,
  error: ProviderSetupRpcError,
});

const WsServerGetNpmReleaseRpc = Rpc.make(WS_METHODS.serverGetNpmRelease, {
  payload: ServerNpmReleaseInput,
  success: Schema.NullOr(ServerNpmRelease),
  error: Schema.Union([ServerNpmReleaseError, EnvironmentAuthorizationError]),
});

const WsServerUpdateServerRpc = Rpc.make(WS_METHODS.serverUpdateServer, {
  payload: ServerSelfUpdateInput,
  success: ServerSelfUpdateResult,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
});

const WsServerUpdateServerWithProgressRpc = Rpc.make(WS_METHODS.serverUpdateServerWithProgress, {
  payload: ServerSelfUpdateInput,
  success: ServerSelfUpdateProgressEvent,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsServerCommitDesktopUpdateRpc = Rpc.make(WS_METHODS.serverCommitDesktopUpdate, {
  payload: DesktopUpdateCommitInput,
  success: ServerSelfUpdateResult,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
});

const WsToolsListRpc = Rpc.make(WS_METHODS.toolsList, {
  payload: AgentToolsListInput,
  success: AgentToolsList,
  error: Schema.Union([AgentToolsListError, ServerSettingsError, EnvironmentAuthorizationError]),
});

/** Servers the environment's agents load from their own configs, ready to add to Harpia's list. */
const WsToolsAgentMcpServersRpc = Rpc.make(WS_METHODS.toolsAgentMcpServers, {
  payload: Schema.Struct({}),
  success: AgentMcpServers,
  error: EnvironmentAuthorizationError,
});

const WsMcpServerProbeRpc = Rpc.make(WS_METHODS.mcpServerProbe, {
  payload: McpServerProbeInput,
  success: McpServerProbeResult,
  error: Schema.Union([McpServerProbeError, ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsPluginsOverviewRpc = Rpc.make(WS_METHODS.pluginsOverview, {
  payload: Schema.Struct({}),
  success: PluginsOverview,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsAddSourceRpc = Rpc.make(WS_METHODS.pluginsAddSource, {
  payload: PluginsAddSourceInput,
  success: PluginSourceSummary,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsSyncSourceRpc = Rpc.make(WS_METHODS.pluginsSyncSource, {
  payload: PluginsSourceIdInput,
  success: PluginSourceSummary,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsRemoveSourceRpc = Rpc.make(WS_METHODS.pluginsRemoveSource, {
  payload: PluginsSourceIdInput,
  success: PluginsRemovedResult,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsInstallRpc = Rpc.make(WS_METHODS.pluginsInstall, {
  payload: PluginsPluginActionInput,
  success: PluginCatalogItem,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsUninstallRpc = Rpc.make(WS_METHODS.pluginsUninstall, {
  payload: PluginsPluginActionInput,
  success: PluginsRemovedResult,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsToggleRpc = Rpc.make(WS_METHODS.pluginsToggle, {
  payload: PluginsTogglePluginInput,
  success: PluginCatalogItem,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsAddSkillRpc = Rpc.make(WS_METHODS.pluginsAddSkill, {
  payload: PluginsAddSkillInput,
  success: PluginSkillEntry,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsUpdateSkillRpc = Rpc.make(WS_METHODS.pluginsUpdateSkill, {
  payload: PluginsUpdateSkillInput,
  success: PluginSkillEntry,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsRemoveSkillRpc = Rpc.make(WS_METHODS.pluginsRemoveSkill, {
  payload: PluginsRemoveSkillInput,
  success: PluginsRemovedResult,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsToggleSkillRpc = Rpc.make(WS_METHODS.pluginsToggleSkill, {
  payload: PluginsToggleSkillInput,
  success: PluginsToggleSkillResult,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsSetSkillModeRpc = Rpc.make(WS_METHODS.pluginsSetSkillMode, {
  payload: PluginsSetSkillModeInput,
  success: PluginsSetSkillModeResult,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsSetPluginSkillsModeRpc = Rpc.make(WS_METHODS.pluginsSetPluginSkillsMode, {
  payload: PluginsSetPluginSkillsModeInput,
  success: PluginsSetPluginSkillsModeResult,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsPluginsReadSkillRpc = Rpc.make(WS_METHODS.pluginsReadSkill, {
  payload: PluginsReadSkillInput,
  success: PluginsReadSkillResult,
  error: Schema.Union([PluginsServiceError, EnvironmentAuthorizationError]),
});

const WsServerRunStorageCleanupRpc = Rpc.make(WS_METHODS.serverRunStorageCleanup, {
  payload: Schema.Struct({}),
  success: StorageCleanupReport,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});
const WsServerGetStorageCleanupReportRpc = Rpc.make(WS_METHODS.serverGetStorageCleanupReport, {
  payload: Schema.Struct({}),
  success: Schema.NullOr(StorageCleanupReport),
  stream: true,
  error: EnvironmentAuthorizationError,
});

const WsServerGetDatabaseStorageRpc = Rpc.make(WS_METHODS.serverGetDatabaseStorage, {
  payload: Schema.Struct({}),
  success: Schema.NullOr(DatabaseStorageStatus),
  stream: true,
  error: EnvironmentAuthorizationError,
});

const ThreadHandoffProjectChoice = Schema.Struct({
  id: Project.fields.id,
  title: Project.fields.title,
  workspaceRoot: Project.fields.workspaceRoot,
});
export type ThreadHandoffProjectChoice = typeof ThreadHandoffProjectChoice.Type;

const ThreadHandoffOption = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  reason: Schema.NullOr(Schema.String),
  projectSelectionRequired: Schema.optionalKey(Schema.Boolean),
  projectChoices: Schema.optionalKey(Schema.Array(ThreadHandoffProjectChoice)),
});
export type ThreadHandoffOption = typeof ThreadHandoffOption.Type;

const WsThreadHandoffOptionsRpc = Rpc.make(WS_METHODS.threadHandoffOptions, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: Schema.Struct({ options: Schema.Array(ThreadHandoffOption) }),
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

const WsThreadHandoffStartRpc = Rpc.make(WS_METHODS.threadHandoffStart, {
  payload: Schema.Struct({
    threadId: ThreadId,
    environmentId: EnvironmentId,
    projectId: Schema.optional(ProjectId),
    /** The agent's request this accepts, when the move answers one. */
    turnItemId: Schema.optional(TurnItemId),
  }),
  success: OrchestrationV2ThreadHandoff,
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

const WsThreadHandoffCancelRpc = Rpc.make(WS_METHODS.threadHandoffCancel, {
  /**
   * With `turnItemId` it declines that request; without, it cancels a move waiting on its turn
   * or clears a failed one. `handoffId` limits it to that move, so a stale dismiss can't end a
   * newer one.
   */
  payload: Schema.Struct({
    threadId: ThreadId,
    turnItemId: Schema.optional(TurnItemId),
    handoffId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({}),
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

/** Makes a thread that was moved here over a limited link an ordinary thread of this environment. */
const WsThreadHandoffAdoptRpc = Rpc.make(WS_METHODS.threadHandoffAdopt, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: Schema.Struct({}),
  error: Schema.Union([ThreadHandoffError, EnvironmentAuthorizationError]),
});

const WsServerReclaimDatabaseSpaceRpc = Rpc.make(WS_METHODS.serverReclaimDatabaseSpace, {
  payload: Schema.Struct({}),
  error: Schema.Union([DatabaseReclaimError, EnvironmentAuthorizationError]),
});

const WsPeerLinksListRpc = Rpc.make(WS_METHODS.peerLinksList, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ links: Schema.Array(PeerLinkSummary) }),
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

/** The unexpired links' names, readable with thread read access. */
const WsPeerLinksNamesRpc = Rpc.make(WS_METHODS.peerLinksNames, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ links: Schema.Array(PeerLinkName) }),
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksLinkRpc = Rpc.make(WS_METHODS.peerLinksLink, {
  payload: PeerLinkCreateInput,
  success: PeerLink,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksUnlinkRpc = Rpc.make(WS_METHODS.peerLinksUnlink, {
  payload: PeerLinkRemoveInput,
  success: PeerLinkRemoveResult,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

/** A linked environment's thread, as its own thread subscription streams it. */
const WsPeerLinksSubscribeThreadRpc = Rpc.make(WS_METHODS.peerLinksSubscribeThread, {
  payload: PeerLinkSubscribeThreadInput,
  success: OrchestrationV2RpcSchemas.subscribeThread.output,
  error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsPeerLinksThreadHistoryPageRpc = Rpc.make(WS_METHODS.peerLinksThreadHistoryPage, {
  payload: PeerLinkThreadHistoryInput,
  success: OrchestrationV2ThreadHistoryPage,
  error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
});

const WsPeerLinksThreadItemRpc = Rpc.make(WS_METHODS.peerLinksThreadItem, {
  payload: PeerLinkThreadItemInput,
  success: OrchestrationV2RpcSchemas.getTurnItem.output,
  error: Schema.Union([PeerLinkThreadReadError, EnvironmentAuthorizationError]),
});

const WsPeerLinksPairClientRpc = Rpc.make(WS_METHODS.peerLinksPairClient, {
  payload: PeerLinkClientPairingInput,
  success: PeerLinkClientPairingResult,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksPairLinkRpc = Rpc.make(WS_METHODS.peerLinksPairLink, {
  payload: PeerLinkLinkPairingInput,
  success: PeerLinkClientPairingResult,
  error: Schema.Union([PeerLinkError, EnvironmentAuthorizationError]),
});

const WsPeerLinksAnswerRequestRpc = Rpc.make(WS_METHODS.peerLinksAnswerRequest, {
  payload: PeerLinkRequestAnswerInput,
  error: Schema.Union([PeerLinkRequestError, EnvironmentAuthorizationError]),
});

// No in-tree caller; installed Swift TestFlight builds still request it.
const WsServerGetSettingsRpc = Rpc.make(WS_METHODS.serverGetSettings, {
  payload: Schema.Struct({}),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({
    patch: ClientServerSettingsPatch,
    providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
    /** Opt-in: encode the reply as default-stripped sparse settings when `settingsDefaultsDigest` matches. */
    sparseResult: Schema.optionalKey(Schema.Boolean),
    /** Compiled digest of client default `ServerSettings`; mismatches fall back to full settings. */
    settingsDefaultsDigest: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  success: ServerSettingsUpdateResult,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsServerDiscoverSourceControlRpc = Rpc.make(WS_METHODS.serverDiscoverSourceControl, {
  payload: Schema.Struct({}),
  success: SourceControlDiscoveryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerCheckSecretSourceRpc = Rpc.make(WS_METHODS.serverCheckSecretSource, {
  payload: Schema.Struct({ source: SecretReference }),
  success: SecretSourceCheckResult,
  error: EnvironmentAuthorizationError,
});

const VaultRpcError = Schema.Union([VaultOperationError, EnvironmentAuthorizationError]);

const WsVaultGetSnapshotRpc = Rpc.make(WS_METHODS.vaultGetSnapshot, {
  payload: VaultGetSnapshotInput,
  success: VaultSnapshot,
  error: VaultRpcError,
});

const WsVaultUpsertSecretRpc = Rpc.make(WS_METHODS.vaultUpsertSecret, {
  payload: VaultUpsertSecretInput,
  success: VaultSecretMetadata,
  error: VaultRpcError,
});

const WsVaultDeleteSecretRpc = Rpc.make(WS_METHODS.vaultDeleteSecret, {
  payload: VaultDeleteSecretInput,
  success: Schema.Struct({ deleted: Schema.Boolean }),
  error: VaultRpcError,
});

const WsVaultRevealSecretRpc = Rpc.make(WS_METHODS.vaultRevealSecret, {
  payload: VaultRevealSecretInput,
  success: VaultRevealSecretResult,
  error: VaultRpcError,
});

const WsVaultImportDotEnvRpc = Rpc.make(WS_METHODS.vaultImportDotEnv, {
  payload: VaultImportDotEnvInput,
  success: VaultImportDotEnvResult,
  error: VaultRpcError,
});

const WsVaultUpsertApiKeyRpc = Rpc.make(WS_METHODS.vaultUpsertApiKey, {
  payload: VaultUpsertApiKeyInput,
  success: VaultApiKeyMetadata,
  error: VaultRpcError,
});

const WsVaultDeleteApiKeyRpc = Rpc.make(WS_METHODS.vaultDeleteApiKey, {
  payload: VaultDeleteApiKeyInput,
  success: Schema.Struct({ deleted: Schema.Boolean }),
  error: VaultRpcError,
});

const WsVaultExecuteHttpRpc = Rpc.make(WS_METHODS.vaultExecuteHttp, {
  payload: VaultExecuteHttpInput,
  success: VaultExecuteHttpResult,
  error: VaultRpcError,
});

const WsVaultUpsertCliProfileRpc = Rpc.make(WS_METHODS.vaultUpsertCliProfile, {
  payload: VaultUpsertCliProfileInput,
  success: VaultCliProfileMetadata,
  error: VaultRpcError,
});

const WsVaultDeleteCliProfileRpc = Rpc.make(WS_METHODS.vaultDeleteCliProfile, {
  payload: VaultDeleteCliProfileInput,
  success: Schema.Struct({ deleted: Schema.Boolean }),
  error: VaultRpcError,
});

const WsVaultRunCliRpc = Rpc.make(WS_METHODS.vaultRunCli, {
  payload: VaultRunCliInput,
  success: VaultRunCommandResult,
  error: VaultRpcError,
});

const WsVaultRunWithSecretsRpc = Rpc.make(WS_METHODS.vaultRunWithSecrets, {
  payload: VaultRunWithSecretsInput,
  success: VaultRunCommandResult,
  error: VaultRpcError,
});

const WsVaultUpdateShieldConfigRpc = Rpc.make(WS_METHODS.vaultUpdateShieldConfig, {
  payload: VaultUpdateShieldConfigInput,
  success: VaultShieldConfig,
  error: VaultRpcError,
});

const WsVaultCheckShieldPathRpc = Rpc.make(WS_METHODS.vaultCheckShieldPath, {
  payload: VaultCheckShieldPathInput,
  success: VaultCheckShieldPathResult,
  error: VaultRpcError,
});

const WsVaultUpdateSudoConfigRpc = Rpc.make(WS_METHODS.vaultUpdateSudoConfig, {
  payload: VaultUpdateSudoConfigInput,
  success: VaultSudoConfig,
  error: VaultRpcError,
});

const WsVaultSetSudoPasswordRpc = Rpc.make(WS_METHODS.vaultSetSudoPassword, {
  payload: VaultSetSudoPasswordInput,
  success: VaultSudoConfig,
  error: VaultRpcError,
});

const WsVaultExecuteSudoRpc = Rpc.make(WS_METHODS.vaultExecuteSudo, {
  payload: VaultExecuteSudoInput,
  success: VaultExecuteSudoResult,
  error: VaultRpcError,
});

const WsVaultCreateGrantRpc = Rpc.make(WS_METHODS.vaultCreateGrant, {
  payload: VaultCreateGrantInput,
  success: VaultGrant,
  error: VaultRpcError,
});

const WsVaultRevokeGrantRpc = Rpc.make(WS_METHODS.vaultRevokeGrant, {
  payload: VaultRevokeGrantInput,
  success: Schema.Struct({ revoked: Schema.Boolean }),
  error: VaultRpcError,
});

const WsVaultListAuditRpc = Rpc.make(WS_METHODS.vaultListAudit, {
  payload: VaultListAuditInput,
  success: VaultListAuditResult,
  error: VaultRpcError,
});

const WsVaultRotateKeyRpc = Rpc.make(WS_METHODS.vaultRotateKey, {
  payload: VaultRotateKeyInput,
  success: VaultRotateKeyResult,
  error: VaultRpcError,
});

const WsVaultUpsertWebCredentialRpc = Rpc.make(WS_METHODS.vaultUpsertWebCredential, {
  payload: VaultUpsertWebCredentialInput,
  success: VaultWebCredentialMetadata,
  error: VaultRpcError,
});

const WsVaultDeleteWebCredentialRpc = Rpc.make(WS_METHODS.vaultDeleteWebCredential, {
  payload: VaultDeleteWebCredentialInput,
  success: Schema.Struct({ deleted: Schema.Boolean }),
  error: VaultRpcError,
});

const WsVaultStartPasskeyRegistrationRpc = Rpc.make(WS_METHODS.vaultStartPasskeyRegistration, {
  payload: VaultStartPasskeyRegistrationInput,
  success: VaultPasskeyRegistrationSession,
  error: VaultRpcError,
});

const WsVaultCancelPasskeyRegistrationRpc = Rpc.make(WS_METHODS.vaultCancelPasskeyRegistration, {
  payload: VaultCancelPasskeyRegistrationInput,
  success: VaultPasskeyRegistrationSession,
  error: VaultRpcError,
});

const WsVaultRevokePasskeyRpc = Rpc.make(WS_METHODS.vaultRevokePasskey, {
  payload: VaultRevokePasskeyInput,
  success: VaultPasskeyMetadata,
  error: VaultRpcError,
});

const WsVaultDeletePasskeyRpc = Rpc.make(WS_METHODS.vaultDeletePasskey, {
  payload: VaultDeletePasskeyInput,
  success: Schema.Struct({ deleted: Schema.Boolean }),
  error: VaultRpcError,
});

const WsVaultSubscribeSsoChallengesRpc = Rpc.make(WS_METHODS.vaultSubscribeSsoChallenges, {
  payload: VaultSubscribeSsoChallengesInput,
  success: VaultSsoChallengeStreamEvent,
  error: VaultRpcError,
  stream: true,
});

const WsVaultRespondSsoChallengeRpc = Rpc.make(WS_METHODS.vaultRespondSsoChallenge, {
  payload: VaultRespondSsoChallengeInput,
  success: VaultSsoChallenge,
  error: VaultRpcError,
});

const WsVaultStartCliSsoLoginRpc = Rpc.make(WS_METHODS.vaultStartCliSsoLogin, {
  payload: VaultStartCliSsoLoginInput,
  success: VaultSsoChallenge,
  error: VaultRpcError,
});

const WsVaultDiscoverLocalClisRpc = Rpc.make(WS_METHODS.vaultDiscoverLocalClis, {
  payload: VaultDiscoverLocalClisInput,
  success: VaultDiscoverLocalClisResult,
  error: VaultRpcError,
});

const WsVaultPreviewTotpCodeRpc = Rpc.make(WS_METHODS.vaultPreviewTotpCode, {
  payload: VaultPreviewTotpCodeInput,
  success: VaultPreviewTotpCodeResult,
  error: VaultRpcError,
});

const WsSecurityGetAuditLogRpc = Rpc.make(WS_METHODS.securityGetAuditLog, {
  payload: SecurityGetAuditLogInput,
  success: SecurityGetAuditLogResult,
  error: VaultRpcError,
});

const WsSecurityVerifyAuditLogRpc = Rpc.make(WS_METHODS.securityVerifyAuditLog, {
  payload: SecurityVerifyAuditLogInput,
  success: SealedAuditVerification,
  error: VaultRpcError,
});

const WsSecurityExportAuditLogRpc = Rpc.make(WS_METHODS.securityExportAuditLog, {
  payload: SecurityExportAuditLogInput,
  success: SealedAuditBundle,
  error: VaultRpcError,
});

const WsPolicyGetSnapshotRpc = Rpc.make(WS_METHODS.policyGetSnapshot, {
  payload: Schema.Struct({}),
  success: PolicySnapshot,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyUpsertRuleRpc = Rpc.make(WS_METHODS.policyUpsertRule, {
  payload: PolicyUpsertRuleInput,
  success: PolicySnapshot,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyDeleteRuleRpc = Rpc.make(WS_METHODS.policyDeleteRule, {
  payload: PolicyDeleteRuleInput,
  success: PolicySnapshot,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyUpdatePeerGuardRpc = Rpc.make(WS_METHODS.policyUpdatePeerGuard, {
  payload: PolicyUpdatePeerGuardInput,
  success: PolicySnapshot,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyEvaluateActionRpc = Rpc.make(WS_METHODS.policyEvaluateAction, {
  payload: PolicyEvaluateActionInput,
  success: PolicyEvaluationResult,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyDecideApprovalRpc = Rpc.make(WS_METHODS.policyDecideApproval, {
  payload: PolicyDecideApprovalInput,
  success: PolicySnapshot,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyCheckGuardHookRpc = Rpc.make(WS_METHODS.policyCheckGuardHook, {
  payload: PolicyGuardHookInput,
  success: PolicyGuardHookStatus,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyInstallGuardHookRpc = Rpc.make(WS_METHODS.policyInstallGuardHook, {
  payload: PolicyGuardHookInput,
  success: PolicyGuardHookStatus,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsPolicyUninstallGuardHookRpc = Rpc.make(WS_METHODS.policyUninstallGuardHook, {
  payload: PolicyGuardHookInput,
  success: PolicyGuardHookStatus,
  error: Schema.Union([ProjectPolicyError, EnvironmentAuthorizationError]),
});

const WsGlobalRulesGetSnapshotRpc = Rpc.make(WS_METHODS.globalRulesGetSnapshot, {
  payload: Schema.Struct({}),
  success: GlobalRulesSnapshot,
  error: Schema.Union([GlobalRulesError, EnvironmentAuthorizationError]),
});

const WsGlobalRulesSaveContentRpc = Rpc.make(WS_METHODS.globalRulesSaveContent, {
  payload: GlobalRulesSaveContentInput,
  success: GlobalRulesSnapshot,
  error: Schema.Union([GlobalRulesError, EnvironmentAuthorizationError]),
});

const WsGlobalRulesSyncTargetsRpc = Rpc.make(WS_METHODS.globalRulesSyncTargets, {
  payload: GlobalRulesSyncTargetsInput,
  success: GlobalRulesSnapshot,
  error: Schema.Union([GlobalRulesError, EnvironmentAuthorizationError]),
});

const WsGlobalRulesUpdatePreferencesRpc = Rpc.make(WS_METHODS.globalRulesUpdatePreferences, {
  payload: GlobalRulesUpdatePreferencesInput,
  success: GlobalRulesSnapshot,
  error: Schema.Union([GlobalRulesError, EnvironmentAuthorizationError]),
});

const WsGlobalRulesRestoreBackupRpc = Rpc.make(WS_METHODS.globalRulesRestoreBackup, {
  payload: GlobalRulesRestoreBackupInput,
  success: GlobalRulesSnapshot,
  error: Schema.Union([GlobalRulesError, EnvironmentAuthorizationError]),
});

const WsHooksWorkflowsGetSnapshotRpc = Rpc.make(WS_METHODS.hooksWorkflowsGetSnapshot, {
  payload: HooksWorkflowsGetSnapshotInput,
  success: HooksWorkflowsSnapshot,
  error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
});

const WsHooksWorkflowsUpsertHookRpc = Rpc.make(WS_METHODS.hooksWorkflowsUpsertHook, {
  payload: HooksWorkflowsUpsertHookInput,
  success: HooksWorkflowsSnapshot,
  error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
});

const WsHooksWorkflowsDeleteHookRpc = Rpc.make(WS_METHODS.hooksWorkflowsDeleteHook, {
  payload: HooksWorkflowsDeleteHookInput,
  success: HooksWorkflowsSnapshot,
  error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
});

const WsHooksWorkflowsToggleAntigravityGroupRpc = Rpc.make(
  WS_METHODS.hooksWorkflowsToggleAntigravityGroup,
  {
    payload: HooksWorkflowsToggleAntigravityGroupInput,
    success: HooksWorkflowsSnapshot,
    error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
  },
);

const WsHooksWorkflowsReadWorkflowRpc = Rpc.make(WS_METHODS.hooksWorkflowsReadWorkflow, {
  payload: HooksWorkflowsReadWorkflowInput,
  success: AgentWorkflowDocument,
  error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
});

const WsHooksWorkflowsSaveWorkflowRpc = Rpc.make(WS_METHODS.hooksWorkflowsSaveWorkflow, {
  payload: HooksWorkflowsSaveWorkflowInput,
  success: HooksWorkflowsSnapshot,
  error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
});

const WsHooksWorkflowsDeleteWorkflowRpc = Rpc.make(WS_METHODS.hooksWorkflowsDeleteWorkflow, {
  payload: HooksWorkflowsDeleteWorkflowInput,
  success: HooksWorkflowsSnapshot,
  error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
});

const WsHooksWorkflowsSyncBuiltinGuardsRpc = Rpc.make(WS_METHODS.hooksWorkflowsSyncBuiltinGuards, {
  payload: HooksWorkflowsSyncBuiltinGuardsInput,
  success: HooksWorkflowsSnapshot,
  error: Schema.Union([HooksWorkflowsError, EnvironmentAuthorizationError]),
});

const WsAiMemoryGetSnapshotRpc = Rpc.make(WS_METHODS.aiMemoryGetSnapshot, {
  payload: Schema.Struct({}),
  success: AiMemorySnapshot,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const WsAiMemoryUpdateConfigRpc = Rpc.make(WS_METHODS.aiMemoryUpdateConfig, {
  payload: AiMemoryUpdateConfigInput,
  success: AiMemorySnapshot,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const WsAiMemoryTestConnectionRpc = Rpc.make(WS_METHODS.aiMemoryTestConnection, {
  payload: Schema.Struct({}),
  success: AiMemoryConnectionStatus,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const WsAiMemorySetProjectLinkRpc = Rpc.make(WS_METHODS.aiMemorySetProjectLink, {
  payload: AiMemorySetProjectLinkInput,
  success: AiMemorySnapshot,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const WsAiMemoryResolveProjectLinkRpc = Rpc.make(WS_METHODS.aiMemoryResolveProjectLink, {
  payload: AiMemoryResolveProjectLinkInput,
  success: AiMemoryProjectLink,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const WsAiMemoryQueryRpc = Rpc.make(WS_METHODS.aiMemoryQuery, {
  payload: AiMemoryQueryInput,
  success: AiMemoryQueryResult,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const WsAiMemoryRecentRpc = Rpc.make(WS_METHODS.aiMemoryRecent, {
  payload: AiMemoryRecentInput,
  success: AiMemoryQueryResult,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const WsAiMemoryReadPageRpc = Rpc.make(WS_METHODS.aiMemoryReadPage, {
  payload: AiMemoryReadPageInput,
  success: AiMemoryPage,
  error: Schema.Union([AiMemoryError, EnvironmentAuthorizationError]),
});

const CodeGraphRpcError = Schema.Union([CodeGraphError, EnvironmentAuthorizationError]);

const WsCodeGraphGetSnapshotRpc = Rpc.make(WS_METHODS.codeGraphGetSnapshot, {
  payload: CodeGraphGetSnapshotInput,
  success: CodeGraphSnapshot,
  error: CodeGraphRpcError,
});

const WsCodeGraphUpdateConfigRpc = Rpc.make(WS_METHODS.codeGraphUpdateConfig, {
  payload: CodeGraphUpdateConfigInput,
  success: CodeGraphSnapshot,
  error: CodeGraphRpcError,
});

const WsCodeGraphCheckStatusRpc = Rpc.make(WS_METHODS.codeGraphCheckStatus, {
  payload: CodeGraphCheckStatusInput,
  success: CodeGraphSnapshot,
  error: CodeGraphRpcError,
});

const WsCodeGraphInstallBinaryRpc = Rpc.make(WS_METHODS.codeGraphInstallBinary, {
  payload: CodeGraphInstallBinaryInput,
  success: CodeGraphSnapshot,
  error: CodeGraphRpcError,
});

const WsCodeGraphIndexRpc = Rpc.make(WS_METHODS.codeGraphIndex, {
  payload: CodeGraphIndexInput,
  success: CodeGraphActionResult,
  error: CodeGraphRpcError,
});

const WsCodeGraphSyncRpc = Rpc.make(WS_METHODS.codeGraphSync, {
  payload: CodeGraphSyncInput,
  success: CodeGraphActionResult,
  error: CodeGraphRpcError,
});

const WsCodeGraphCancelQueueRpc = Rpc.make(WS_METHODS.codeGraphCancelQueue, {
  payload: CodeGraphCancelQueueInput,
  success: CodeGraphCancelQueueResult,
  error: CodeGraphRpcError,
});

const WsCodeGraphRemoveIndexRpc = Rpc.make(WS_METHODS.codeGraphRemoveIndex, {
  payload: CodeGraphRemoveIndexInput,
  success: CodeGraphRemoveIndexResult,
  error: CodeGraphRpcError,
});

const WsCodeGraphSubscribeStatusRpc = Rpc.make(WS_METHODS.codeGraphSubscribeStatus, {
  payload: CodeGraphSubscribeStatusInput,
  success: CodeGraphStatusEvent,
  error: CodeGraphRpcError,
  stream: true,
});

const WakaTimeRpcError = Schema.Union([WakaTimeError, EnvironmentAuthorizationError]);

const WsWakaTimeGetSnapshotRpc = Rpc.make(WS_METHODS.wakatimeGetSnapshot, {
  payload: Schema.Struct({}),
  success: WakaTimeSnapshot,
  error: WakaTimeRpcError,
});

const WsWakaTimeUpdateConfigRpc = Rpc.make(WS_METHODS.wakatimeUpdateConfig, {
  payload: WakaTimeUpdateConfigInput,
  success: WakaTimeSnapshot,
  error: WakaTimeRpcError,
});

const WsWakaTimeTestConnectionRpc = Rpc.make(WS_METHODS.wakatimeTestConnection, {
  payload: Schema.Struct({}),
  success: WakaTimeTestConnectionResult,
  error: WakaTimeRpcError,
});

const CollabRpcFailure = Schema.Union([CollabRpcError, EnvironmentAuthorizationError]);

const WsCollabStatusRpc = Rpc.make(WS_METHODS.collabStatus, {
  payload: Schema.Struct({}),
  success: CollabStatusSnapshot,
  error: CollabRpcFailure,
});

const WsCollabConnectRpc = Rpc.make(WS_METHODS.collabConnect, {
  payload: CollabConnectInput,
  success: CollabStatusSnapshot,
  error: CollabRpcFailure,
});

const WsCollabDisconnectRpc = Rpc.make(WS_METHODS.collabDisconnect, {
  payload: Schema.Struct({}),
  success: CollabStatusSnapshot,
  error: CollabRpcFailure,
});

const WsCollabExportBackupKeyRpc = Rpc.make(WS_METHODS.collabExportBackupKey, {
  payload: Schema.Struct({}),
  success: CollabBackupKeyExportResult,
  error: CollabRpcFailure,
});

const WsCollabRestoreBackupKeyRpc = Rpc.make(WS_METHODS.collabRestoreBackupKey, {
  payload: CollabRestoreBackupKeyInput,
  success: CollabStatusSnapshot,
  error: CollabRpcFailure,
});

const EmailRpcFailure = Schema.Union([EmailRpcError, EnvironmentAuthorizationError]);

const WsEmailStatusRpc = Rpc.make(WS_METHODS.emailStatus, {
  payload: Schema.Struct({}),
  success: EmailStatusSnapshot,
  error: EmailRpcFailure,
});

const WsEmailConfigureRpc = Rpc.make(WS_METHODS.emailConfigure, {
  payload: EmailConfigureInput,
  success: EmailStatusSnapshot,
  error: EmailRpcFailure,
});

const WsEmailTestRpc = Rpc.make(WS_METHODS.emailTest, {
  payload: EmailTestInput,
  success: EmailTestResult,
  error: EmailRpcFailure,
});

const WsEmailDisconnectRpc = Rpc.make(WS_METHODS.emailDisconnect, {
  payload: EmailDisconnectInput,
  success: EmailStatusSnapshot,
  error: EmailRpcFailure,
});

const WsEmailSetDefaultRpc = Rpc.make(WS_METHODS.emailSetDefault, {
  payload: EmailSetDefaultInput,
  success: EmailStatusSnapshot,
  error: EmailRpcFailure,
});

const WsCollabListMembersRpc = Rpc.make(WS_METHODS.collabListMembers, {
  payload: Schema.Struct({}),
  success: Schema.Array(CollabMember),
  error: CollabRpcFailure,
});

const WsCollabCreateInviteRpc = Rpc.make(WS_METHODS.collabCreateInvite, {
  payload: CollabCreateInviteInput,
  success: CollabCreateInviteResult,
  error: CollabRpcFailure,
});

const WsCollabListInvitesRpc = Rpc.make(WS_METHODS.collabListInvites, {
  payload: Schema.Struct({}),
  success: Schema.Array(CollabInvite),
  error: CollabRpcFailure,
});

const WsCollabRevokeInviteRpc = Rpc.make(WS_METHODS.collabRevokeInvite, {
  payload: Schema.Struct({ inviteId: Schema.String }),
  success: Schema.Boolean,
  error: CollabRpcFailure,
});

const WsCollabRevokeMemberRpc = Rpc.make(WS_METHODS.collabRevokeMember, {
  payload: Schema.Struct({ userId: Schema.String }),
  success: Schema.Boolean,
  error: CollabRpcFailure,
});

const WsCollabListThreadsRpc = Rpc.make(WS_METHODS.collabListThreads, {
  payload: Schema.Struct({}),
  success: Schema.Array(CollabThreadSummary),
  error: CollabRpcFailure,
});

const WsCollabCreateThreadRpc = Rpc.make(WS_METHODS.collabCreateThread, {
  payload: CollabCreateThreadInput,
  success: CollabThreadSummary,
  error: CollabRpcFailure,
});

const WsCollabAddMemberRpc = Rpc.make(WS_METHODS.collabAddMember, {
  payload: CollabAddMemberInput,
  success: Schema.Boolean,
  error: CollabRpcFailure,
});

const WsCollabGetThreadRpc = Rpc.make(WS_METHODS.collabGetThread, {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: CollabThreadDetail,
  error: CollabRpcFailure,
});

const WsCollabPublishRevisionRpc = Rpc.make(WS_METHODS.collabPublishRevision, {
  payload: CollabPublishRevisionInput,
  success: CollabRevision,
  error: CollabRpcFailure,
});

const WsCollabSendMessageRpc = Rpc.make(WS_METHODS.collabSendMessage, {
  payload: CollabSendMessageInput,
  success: CollabMessage,
  error: CollabRpcFailure,
});

const WsCollabCreatePinRpc = Rpc.make(WS_METHODS.collabCreatePin, {
  payload: CollabCreatePinInput,
  success: CollabSpatialPin,
  error: CollabRpcFailure,
});

const WsCollabReplyPinRpc = Rpc.make(WS_METHODS.collabReplyPin, {
  payload: CollabReplyPinInput,
  success: Schema.Boolean,
  error: CollabRpcFailure,
});

const WsCollabSetPinStatusRpc = Rpc.make(WS_METHODS.collabSetPinStatus, {
  payload: CollabSetPinStatusInput,
  success: Schema.Boolean,
  error: CollabRpcFailure,
});

const WsCollabSetVerdictRpc = Rpc.make(WS_METHODS.collabSetVerdict, {
  payload: CollabSetVerdictInput,
  success: CollabVerdict,
  error: CollabRpcFailure,
});

const WsCollabHostStatusRpc = Rpc.make(WS_METHODS.collabHostStatus, {
  payload: Schema.Struct({}),
  success: CollabHostStatus,
  error: CollabRpcFailure,
});

const WsCollabHostStartRpc = Rpc.make(WS_METHODS.collabHostStart, {
  payload: CollabHostStartInput,
  success: CollabHostStatus,
  error: CollabRpcFailure,
});

const WsCollabHostStopRpc = Rpc.make(WS_METHODS.collabHostStop, {
  payload: Schema.Struct({}),
  success: CollabHostStatus,
  error: CollabRpcFailure,
});

const WsCollabSubscribeRpc = Rpc.make(WS_METHODS.collabSubscribe, {
  payload: Schema.Struct({}),
  success: CollabRealtimeEvent,
  stream: true,
});

const WsStudioContextualDbRpc = Rpc.make(WS_METHODS.studioContextualDb, {
  payload: StudioContextualDbInput,
  success: StudioContextualDbResult,
  error: CollabRpcFailure,
});

const WsWakaTimeRecordHeartbeatRpc = Rpc.make(WS_METHODS.wakatimeRecordHeartbeat, {
  payload: WakaTimeRecordHeartbeatInput,
  success: WakaTimeStatus,
  error: WakaTimeRpcError,
});

const WsWakaTimeFlushQueueRpc = Rpc.make(WS_METHODS.wakatimeFlushQueue, {
  payload: Schema.Struct({}),
  success: WakaTimeFlushResult,
  error: WakaTimeRpcError,
});

const WsWakaTimeRefreshTodayRpc = Rpc.make(WS_METHODS.wakatimeRefreshToday, {
  payload: WakaTimeRefreshTodayInput,
  success: WakaTimeStatus,
  error: WakaTimeRpcError,
});

const WsServerSearchAcpRegistryRpc = Rpc.make(WS_METHODS.serverSearchAcpRegistry, {
  payload: AcpRegistrySearchInput,
  success: AcpRegistrySearchResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerPrepareAcpRegistryAgentRpc = Rpc.make(WS_METHODS.serverPrepareAcpRegistryAgent, {
  payload: AcpRegistryPrepareInput,
  success: AcpRegistryPrepareResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerUninstallAcpRegistryManagedBinaryRpc = Rpc.make(
  WS_METHODS.serverUninstallAcpRegistryManagedBinary,
  {
    payload: AcpRegistryManagedBinaryUninstallInput,
    success: AcpRegistryManagedBinaryUninstallResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  },
);

const WsServerAcceptAcpRegistryUrlAuthRpc = Rpc.make(WS_METHODS.serverAcceptAcpRegistryUrlAuth, {
  payload: AcpRegistryAcceptUrlAuthInput,
  success: AcpRegistryAcceptUrlAuthResult,
  error: EnvironmentAuthorizationError,
});

const WsServerListAcpRegistrySessionsRpc = Rpc.make(WS_METHODS.serverListAcpRegistrySessions, {
  payload: AcpRegistryListSessionsInput,
  success: AcpRegistryListSessionsResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerImportAcpRegistrySessionRpc = Rpc.make(WS_METHODS.serverImportAcpRegistrySession, {
  payload: AcpRegistryImportSessionInput,
  success: AcpRegistryImportSessionResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerDeleteAcpRegistrySessionRpc = Rpc.make(WS_METHODS.serverDeleteAcpRegistrySession, {
  payload: AcpRegistryDeleteSessionInput,
  success: AcpRegistryDeleteSessionResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerListAcpRegistryProvidersRpc = Rpc.make(WS_METHODS.serverListAcpRegistryProviders, {
  payload: AcpRegistryListProvidersInput,
  success: AcpRegistryListProvidersResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerSetAcpRegistryProviderRpc = Rpc.make(WS_METHODS.serverSetAcpRegistryProvider, {
  payload: AcpRegistrySetProviderInput,
  success: AcpRegistrySetProviderResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerDisableAcpRegistryProviderRpc = Rpc.make(
  WS_METHODS.serverDisableAcpRegistryProvider,
  {
    payload: AcpRegistryDisableProviderInput,
    success: AcpRegistryDisableProviderResult,
    error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
  },
);

const WsServerLogoutAcpRegistryRpc = Rpc.make(WS_METHODS.serverLogoutAcpRegistry, {
  payload: AcpRegistryLogoutInput,
  success: AcpRegistryLogoutResult,
  error: Schema.Union([AcpRegistryOperationError, EnvironmentAuthorizationError]),
});

const WsServerGetTraceDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerTraceDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetProcessDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerProcessDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetHostResourcesRpc = Rpc.make(WS_METHODS.serverGetHostResources, {
  payload: Schema.Struct({}),
  success: HostResourcesSnapshot,
  error: EnvironmentAuthorizationError,
});

const WsServerGetProcessResourceHistoryRpc = Rpc.make(WS_METHODS.serverGetProcessResourceHistory, {
  payload: ServerProcessResourceHistoryInput,
  success: ServerProcessResourceHistoryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerGetResourceTelemetryHistoryRpc = Rpc.make(
  WS_METHODS.serverGetResourceTelemetryHistory,
  {
    payload: ResourceTelemetryHistoryInput,
    success: ResourceTelemetryHistory,
    error: EnvironmentAuthorizationError,
  },
);

const WsServerRetryResourceTelemetryRpc = Rpc.make(WS_METHODS.serverRetryResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetryRetryResult,
  error: EnvironmentAuthorizationError,
});

const WsServerCheckOtlpEndpointRpc = Rpc.make(WS_METHODS.serverCheckOtlpEndpoint, {
  payload: OtlpEndpointCheckInput,
  success: OtlpEndpointCheckResult,
  error: EnvironmentAuthorizationError,
});

const WsServerListTextGeneratorModelsRpc = Rpc.make(WS_METHODS.serverListTextGeneratorModels, {
  payload: ListTextGeneratorModelsInput,
  success: ListTextGeneratorModelsResult,
  error: Schema.Union([TextGeneratorError, EnvironmentAuthorizationError]),
});

const WsServerPrepareTriageRpc = Rpc.make(WS_METHODS.serverPrepareTriage, {
  payload: ServerPrepareTriageInput,
  success: ServerPrepareTriageResult,
  error: Schema.Union([ServerPrepareTriageError, EnvironmentAuthorizationError]),
});

const WsServerGetUsageSummaryRpc = Rpc.make(WS_METHODS.serverGetUsageSummary, {
  payload: UsageSummaryInput,
  success: UsageSummary,
  error: Schema.Union([EnvironmentAuthorizationError, UsageReadError]),
});

const WsServerRefreshUsageRatesRpc = Rpc.make(WS_METHODS.serverRefreshUsageRates, {
  payload: Schema.Struct({}),
  success: UsagePricing,
  error: EnvironmentAuthorizationError,
});

const TelemetryRpcFailure = Schema.Union([EnvironmentAuthorizationError, TelemetryRpcError]);

const WsServerTelemetryOverviewRpc = Rpc.make(WS_METHODS.serverTelemetryOverview, {
  payload: TelemetryOverviewInput,
  success: TelemetryOverviewResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetrySearchActionsRpc = Rpc.make(WS_METHODS.serverTelemetrySearchActions, {
  payload: TelemetryActionsSearchInput,
  success: TelemetryActionsSearchResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetryActionDetailRpc = Rpc.make(WS_METHODS.serverTelemetryActionDetail, {
  payload: TelemetryActionDetailInput,
  success: TelemetryActionDetailResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetrySessionTimelineRpc = Rpc.make(WS_METHODS.serverTelemetrySessionTimeline, {
  payload: TelemetrySessionTimelineInput,
  success: TelemetrySessionTimelineResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetryCostRpc = Rpc.make(WS_METHODS.serverTelemetryCost, {
  payload: TelemetryCostInput,
  success: TelemetryCostResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetryListScopesRpc = Rpc.make(WS_METHODS.serverTelemetryListScopes, {
  payload: TelemetryScopeListInput,
  success: TelemetryScopeListResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetryCreateScopeRpc = Rpc.make(WS_METHODS.serverTelemetryCreateScope, {
  payload: TelemetryScopeCreateInput,
  success: TelemetryScopeSummary,
  error: TelemetryRpcFailure,
});

const WsServerTelemetryScopeReportRpc = Rpc.make(WS_METHODS.serverTelemetryScopeReport, {
  payload: TelemetryScopeGetInput,
  success: TelemetryScopeReportResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetryExportAtelRpc = Rpc.make(WS_METHODS.serverTelemetryExportAtel, {
  payload: TelemetryExportAtelInput,
  success: TelemetryExportAtelResult,
  error: TelemetryRpcFailure,
});

const WsServerTelemetryExportAtelLocalRpc = Rpc.make(WS_METHODS.serverTelemetryExportAtelLocal, {
  payload: TelemetryExportAtelLocalInput,
  success: TelemetryExportAtelLocalResult,
  error: TelemetryRpcFailure,
});

const WsServerSignalProcessRpc = Rpc.make(WS_METHODS.serverSignalProcess, {
  payload: ServerSignalProcessInput,
  success: ServerSignalProcessResult,
  error: EnvironmentAuthorizationError,
});

const WsCloudGetRelayClientStatusRpc = Rpc.make(WS_METHODS.cloudGetRelayClientStatus, {
  payload: Schema.Struct({}),
  success: RelayClientStatusSchema,
  error: EnvironmentAuthorizationError,
});

const WsCloudInstallRelayClientRpc = Rpc.make(WS_METHODS.cloudInstallRelayClient, {
  payload: Schema.Struct({}),
  success: RelayClientInstallProgressEventSchema,
  error: Schema.Union([RelayClientInstallFailedError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsServerReportClientActivityRpc = Rpc.make(WS_METHODS.serverReportClientActivity, {
  payload: ClientActivityReportInput,
  error: EnvironmentAuthorizationError,
});

const PullRequestRpcError = Schema.Union([
  PullRequestUnavailableError,
  PullRequestOperationError,
  EnvironmentAuthorizationError,
]);

const WsPullRequestsListRpc = Rpc.make(WS_METHODS.pullRequestsList, {
  payload: PullRequestListInput,
  success: PullRequestListResult,
  error: PullRequestRpcError,
});

// GitHub line counts cost 40-60% of the listing read; fetch separately so rows arrive first.
const WsPullRequestsListStatsRpc = Rpc.make(WS_METHODS.pullRequestsListStats, {
  payload: PullRequestListStatsInput,
  success: PullRequestListStatsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsFilterOptionsRpc = Rpc.make(WS_METHODS.pullRequestsFilterOptions, {
  payload: PullRequestFilterOptionsInput,
  success: PullRequestFilterOptions,
  error: PullRequestRpcError,
});

const WsPullRequestsRoutingRpc = Rpc.make(WS_METHODS.pullRequestsRouting, {
  payload: PullRequestRef,
  success: PullRequestRoutingResult,
  error: PullRequestRpcError,
});

const WsPullRequestsRoutingIdentityRpc = Rpc.make(WS_METHODS.pullRequestsRoutingIdentity, {
  payload: PullRequestRoutingIdentityInput,
  success: PullRequestRoutingIdentityResult,
  error: PullRequestRpcError,
});

const WsPullRequestsSummaryRpc = Rpc.make(WS_METHODS.pullRequestsSummary, {
  payload: PullRequestRef,
  success: PullRequestSummary,
  error: PullRequestRpcError,
});

const WsPullRequestsStackRpc = Rpc.make(WS_METHODS.pullRequestsStack, {
  payload: PullRequestRef,
  success: Schema.NullOr(PullRequestStack),
  error: PullRequestRpcError,
});

const WsPullRequestsLinkedThreadsRpc = Rpc.make(WS_METHODS.pullRequestsLinkedThreads, {
  payload: PullRequestRef,
  success: PullRequestLinkedThreadsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsDetailRpc = Rpc.make(WS_METHODS.pullRequestsDetail, {
  payload: PullRequestRef,
  success: PullRequestDetail,
  error: PullRequestRpcError,
});

const WsPullRequestsPreviewRpc = Rpc.make(WS_METHODS.pullRequestsPreview, {
  payload: PullRequestRef,
  success: PullRequestPreview,
  error: PullRequestRpcError,
});

const WsPullRequestsChecksRpc = Rpc.make(WS_METHODS.pullRequestsChecks, {
  payload: PullRequestRef,
  success: Schema.NullOr(PullRequestChecks),
  error: PullRequestRpcError,
});

const WsPullRequestsActivityRpc = Rpc.make(WS_METHODS.pullRequestsActivity, {
  payload: PullRequestRef,
  success: PullRequestActivity,
  error: PullRequestRpcError,
});

const WsPullRequestsReviewGuideRpc = Rpc.make(WS_METHODS.pullRequestsReviewGuide, {
  payload: PullRequestRef,
  success: PullRequestReviewGuideResult,
  error: PullRequestRpcError,
});

const WsPullRequestsGenerateReviewGuideRpc = Rpc.make(WS_METHODS.pullRequestsGenerateReviewGuide, {
  payload: PullRequestRef,
  success: PullRequestReviewGuideResult,
  error: PullRequestRpcError,
});

const WsPullRequestsThreadCommentsRpc = Rpc.make(WS_METHODS.pullRequestsThreadComments, {
  payload: PullRequestThreadCommentsInput,
  success: PullRequestThreadCommentsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsDiffFileContentsRpc = Rpc.make(WS_METHODS.pullRequestsDiffFileContents, {
  payload: PullRequestDiffFileContentsInput,
  success: PullRequestDiffFileContentsResult,
  error: PullRequestRpcError,
});

const WsPullRequestsFilesViewedRpc = Rpc.make(WS_METHODS.pullRequestsFilesViewed, {
  payload: PullRequestRef,
  success: PullRequestFilesViewedResult,
  error: PullRequestRpcError,
});

const WsPullRequestsChangeBreakdownRpc = Rpc.make(WS_METHODS.pullRequestsChangeBreakdown, {
  payload: PullRequestRef,
  success: PullRequestChangeBreakdown,
  error: PullRequestRpcError,
});

const WsPullRequestsSetFilesViewedRpc = Rpc.make(WS_METHODS.pullRequestsSetFilesViewed, {
  payload: PullRequestSetFilesViewedInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsRunActionRpc = Rpc.make(WS_METHODS.pullRequestsRunAction, {
  payload: PullRequestActionInput,
  // Undefined unless asked for with replyWithSummary, or when the host's reply lacked it.
  success: Schema.UndefinedOr(PullRequestSummary),
  error: PullRequestRpcError,
});

const WsPullRequestsUpdateRpc = Rpc.make(WS_METHODS.pullRequestsUpdate, {
  payload: PullRequestUpdateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsCommentRpc = Rpc.make(WS_METHODS.pullRequestsComment, {
  payload: PullRequestCommentInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsUpdateCommentRpc = Rpc.make(WS_METHODS.pullRequestsUpdateComment, {
  payload: PullRequestCommentUpdateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSubmitReviewRpc = Rpc.make(WS_METHODS.pullRequestsSubmitReview, {
  payload: PullRequestSubmitReviewInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsReplyToThreadRpc = Rpc.make(WS_METHODS.pullRequestsReplyToThread, {
  payload: PullRequestThreadReplyInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSetThreadResolutionRpc = Rpc.make(WS_METHODS.pullRequestsSetThreadResolution, {
  payload: PullRequestThreadResolutionInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSetReactionRpc = Rpc.make(WS_METHODS.pullRequestsSetReaction, {
  payload: PullRequestReactionInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsInvalidateRpc = Rpc.make(WS_METHODS.pullRequestsInvalidate, {
  payload: PullRequestInvalidateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsReportStateRpc = Rpc.make(WS_METHODS.pullRequestsReportState, {
  payload: PullRequestReportStateInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsSubscribeRefreshesRpc = Rpc.make(WS_METHODS.pullRequestsSubscribeRefreshes, {
  payload: PullRequestSubscribeRefreshesInput,
  success: PullRequestRefreshSignal,
  error: EnvironmentAuthorizationError,
  stream: true,
});

// Separate from the refreshes above so linked-thread changes don't refetch forge-backed reads.
const WsPullRequestsSubscribeLinkedThreadRefreshesRpc = Rpc.make(
  WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
  {
    payload: Schema.Struct({}),
    success: NonNegativeInt,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

// Fetch reviewer candidates only when the menu opens to avoid unused host requests.
const WsPullRequestsReviewerCandidatesRpc = Rpc.make(WS_METHODS.pullRequestsReviewerCandidates, {
  payload: PullRequestReviewerCandidatesInput,
  success: PullRequestReviewerCandidateList,
  error: PullRequestRpcError,
});

const WsPullRequestsRequestReviewersRpc = Rpc.make(WS_METHODS.pullRequestsRequestReviewers, {
  payload: PullRequestReviewerRequestInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const WsPullRequestsLabelCandidatesRpc = Rpc.make(WS_METHODS.pullRequestsLabelCandidates, {
  payload: PullRequestRef,
  success: PullRequestLabelCandidateList,
  error: PullRequestRpcError,
});

const WsPullRequestsSetLabelsRpc = Rpc.make(WS_METHODS.pullRequestsSetLabels, {
  payload: PullRequestLabelChangeInput,
  success: Schema.Void,
  error: PullRequestRpcError,
});

const IssueRpcError = Schema.Union([
  IssueUnavailableError,
  IssueOperationError,
  EnvironmentAuthorizationError,
]);

const WsIssuesListRpc = Rpc.make(WS_METHODS.issuesList, {
  payload: IssueListInput,
  success: IssueListResult,
  error: IssueRpcError,
});

const WsIssuesSummariesRpc = Rpc.make(WS_METHODS.issuesSummaries, {
  payload: IssueSummariesInput,
  success: Schema.Array(IssueSummary),
  error: IssueRpcError,
});

const WsIssuesDetailRpc = Rpc.make(WS_METHODS.issuesDetail, {
  payload: IssueDetailInput,
  success: IssueDetail,
  error: IssueRpcError,
});

/** Older comments, one page at a time, past the cursor the detail handed over. */
const WsIssuesLinkedThreadsRpc = Rpc.make(WS_METHODS.issuesLinkedThreads, {
  payload: ThreadIssueKey,
  success: IssueLinkedThreadsResult,
  error: IssueRpcError,
});

const WsIssuesCommentsRpc = Rpc.make(WS_METHODS.issuesComments, {
  payload: IssueCommentsPageInput,
  success: IssueCommentsPage,
  error: IssueRpcError,
});

const WsIssuesTemplatesRpc = Rpc.make(WS_METHODS.issuesTemplates, {
  payload: IssueScopeRef,
  success: IssueTemplateList,
  error: IssueRpcError,
});

/** Read when a label or assignee picker opens, not with every issue. */
const WsIssuesCandidatesRpc = Rpc.make(WS_METHODS.issuesCandidates, {
  payload: IssueCandidatesInput,
  success: IssueCandidates,
  error: IssueRpcError,
});

const WsIssuesCreateRpc = Rpc.make(WS_METHODS.issuesCreate, {
  payload: IssueCreateInput,
  success: IssueCreateResult,
  error: IssueRpcError,
});

const WsIssuesCommentRpc = Rpc.make(WS_METHODS.issuesComment, {
  payload: IssueCommentInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const WsIssuesUpdateRpc = Rpc.make(WS_METHODS.issuesUpdate, {
  payload: IssueUpdateInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const WsIssuesSetStateRpc = Rpc.make(WS_METHODS.issuesSetState, {
  payload: IssueSetStateInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const WsIssuesReactRpc = Rpc.make(WS_METHODS.issuesReact, {
  payload: IssueReactionInput,
  success: Schema.Void,
  error: IssueRpcError,
});

const IssueTrackerRpcError = Schema.Union([
  IssueTrackerConnectionError,
  EnvironmentAuthorizationError,
]);

/** Every standalone tracker this server ships, each with its connection probed afresh. */
const WsIssueTrackersListRpc = Rpc.make(WS_METHODS.issueTrackersList, {
  payload: Schema.Struct({}),
  success: IssueTrackerConnectionList,
  error: IssueTrackerRpcError,
});

/**
 * Verifies the credential against the tracker before storing it; the result is the new status.
 * A null token disconnects, which also unbinds every project that pointed at the tracker.
 */
const WsIssueTrackersConnectRpc = Rpc.make(WS_METHODS.issueTrackersConnect, {
  payload: IssueTrackerConnectInput,
  success: IssueTrackerConnection,
  error: IssueTrackerRpcError,
});

const WsIssueTrackersBindProjectRpc = Rpc.make(WS_METHODS.issueTrackersBindProject, {
  payload: IssueTrackerBindProjectInput,
  success: Schema.Void,
  error: IssueTrackerRpcError,
});

const WsSourceControlLookupRepositoryRpc = Rpc.make(WS_METHODS.sourceControlLookupRepository, {
  payload: SourceControlRepositoryLookupInput,
  success: SourceControlRepositoryInfo,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsSourceControlCloneRepositoryRpc = Rpc.make(WS_METHODS.sourceControlCloneRepository, {
  payload: SourceControlCloneRepositoryInput,
  success: SourceControlCloneRepositoryResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

// Starts a device-flow sign-in the server finishes on its own, so a client can leave meanwhile.
const WsSourceControlSignInStartRpc = Rpc.make(WS_METHODS.sourceControlSignInStart, {
  payload: SourceControlSignInInput,
  success: SourceControlSignInPrompt,
  error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
});

// Resolves when the sign-in `signInStart` began ends, however long the user takes.
const WsSourceControlSignInWaitRpc = Rpc.make(WS_METHODS.sourceControlSignInWait, {
  payload: SourceControlSignInInput,
  success: SourceControlSignInResult,
  error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
});

// Ends the sign-in `signInStart` began, so approving the code afterwards signs nothing in.
const WsSourceControlSignInCancelRpc = Rpc.make(WS_METHODS.sourceControlSignInCancel, {
  payload: SourceControlSignInInput,
  success: Schema.Void,
  error: Schema.Union([SourceControlSignInError, EnvironmentAuthorizationError]),
});

const WsSourceControlAppAccessRpc = Rpc.make(WS_METHODS.sourceControlAppAccess, {
  payload: SourceControlAppAccessInput,
  success: SourceControlAppAccess,
  error: EnvironmentAuthorizationError,
});

// False when the server's forge account has not starred the repository or the forge cannot say.
const WsSourceControlStarredRpc = Rpc.make(WS_METHODS.sourceControlStarred, {
  payload: SourceControlStarredInput,
  success: Schema.Boolean,
  error: EnvironmentAuthorizationError,
});

// Stars the repository as the server's forge account. False when the forge refused or cannot star.
const WsSourceControlStarRpc = Rpc.make(WS_METHODS.sourceControlStar, {
  payload: SourceControlStarredInput,
  success: Schema.Boolean,
  error: EnvironmentAuthorizationError,
});

// Returns when the project exists and cloning starts; progress uses the subscription.
const WsProjectCloneStartRpc = Rpc.make(WS_METHODS.projectCloneStart, {
  payload: ProjectCloneStartInput,
  success: ProjectCloneStartResult,
  error: Schema.Union([
    SourceControlRepositoryError,
    OrchestrationDispatchCommandError,
    EnvironmentAuthorizationError,
  ]),
});

const WsProjectCloneCancelRpc = Rpc.make(WS_METHODS.projectCloneCancel, {
  payload: ProjectCloneActionInput,
  success: ProjectCloneActionResult,
  error: EnvironmentAuthorizationError,
});

const WsProjectCloneRetryRpc = Rpc.make(WS_METHODS.projectCloneRetry, {
  payload: ProjectCloneActionInput,
  success: ProjectCloneActionResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsSubscribeProjectClonesRpc = Rpc.make(WS_METHODS.subscribeProjectClones, {
  payload: ProjectCloneSubscribeInput,
  success: ProjectCloneListEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSourceControlPublishRepositoryRpc = Rpc.make(WS_METHODS.sourceControlPublishRepository, {
  payload: SourceControlPublishRepositoryInput,
  success: SourceControlPublishRepositoryResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

const WsProjectsSearchEntriesRpc = Rpc.make(WS_METHODS.projectsSearchEntries, {
  payload: ProjectSearchEntriesInput,
  success: ProjectSearchEntriesResult,
  error: Schema.Union([ProjectSearchEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsSearchContentsRpc = Rpc.make(WS_METHODS.projectsSearchContents, {
  payload: ProjectSearchContentsInput,
  success: ProjectSearchContentsResult,
  error: Schema.Union([ProjectSearchContentsError, EnvironmentAuthorizationError]),
});

const WsProjectsListEntriesRpc = Rpc.make(WS_METHODS.projectsListEntries, {
  payload: ProjectListEntriesInput,
  success: ProjectListEntriesResult,
  error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsListIgnoredFilesRpc = Rpc.make(WS_METHODS.projectsListIgnoredFiles, {
  payload: ProjectListIgnoredFilesInput,
  success: ProjectListIgnoredFilesResult,
  error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
});

const WsProjectsReadFileRpc = Rpc.make(WS_METHODS.projectsReadFile, {
  payload: ProjectReadFileInput,
  success: ProjectReadFileResult,
  error: Schema.Union([ProjectReadFileError, EnvironmentAuthorizationError]),
});

const WsProjectsWriteFileRpc = Rpc.make(WS_METHODS.projectsWriteFile, {
  payload: ProjectWriteFileInput,
  success: ProjectWriteFileResult,
  error: Schema.Union([ProjectWriteFileError, EnvironmentAuthorizationError]),
});

const WsProjectsMutateRpc = Rpc.make(WS_METHODS.projectsMutate, {
  payload: ProjectMutation,
  success: Project,
  error: Schema.Union([ProjectMutationError, EnvironmentAuthorizationError]),
});

const WsProjectsEnsureScratchRpc = Rpc.make(WS_METHODS.projectsEnsureScratch, {
  payload: Schema.Struct({}),
  success: ProjectEnsureScratchResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsProjectsCreateNewRpc = Rpc.make(WS_METHODS.projectsCreateNew, {
  payload: ProjectCreateNewInput,
  success: ProjectCreateNewResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsProjectsCreateFromThreadRpc = Rpc.make(WS_METHODS.projectsCreateFromThread, {
  payload: ProjectCreateFromThreadInput,
  success: ProjectCreateFromThreadResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

export const ThreadWorkspaceDestination = Schema.Union([
  Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
  Schema.Struct({ type: Schema.Literal("scratch") }),
  Schema.Struct({ type: Schema.Literal("directory"), path: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("project-directory"), path: TrimmedNonEmptyString }),
]);
export type ThreadWorkspaceDestination = typeof ThreadWorkspaceDestination.Type;

const WsThreadsMoveWorkspaceRpc = Rpc.make(WS_METHODS.threadsMoveWorkspace, {
  payload: Schema.Struct({
    threadId: ThreadId,
    target: ThreadWorkspaceDestination,
  }),
  success: Schema.Struct({ projectId: ProjectId, cwd: TrimmedNonEmptyString }),
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: LaunchEditorInput,
  error: Schema.Union([ExternalLauncherError, EnvironmentAuthorizationError]),
});

const WsFilesystemGetMetadataRpc = Rpc.make(WS_METHODS.filesystemGetMetadata, {
  payload: FilesystemGetMetadataInput,
  success: FilesystemGetMetadataResult,
  error: EnvironmentAuthorizationError,
});

const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: Schema.Union([FilesystemBrowseError, EnvironmentAuthorizationError]),
});

const WsWorkspaceListFoldersRpc = Rpc.make(WS_METHODS.workspaceListFolders, {
  payload: WorkspaceListFoldersInput,
  success: WorkspaceListFoldersResult,
  error: Schema.Union([WorkspaceFoldersError, EnvironmentAuthorizationError]),
});

const WsWorkspaceScanFoldersRpc = Rpc.make(WS_METHODS.workspaceScanFolders, {
  payload: WorkspaceScanFoldersInput,
  success: WorkspaceScanFoldersResult,
  error: Schema.Union([WorkspaceFoldersError, EnvironmentAuthorizationError]),
});

const WsWorkspaceTaskFolderRpc = Rpc.make(WS_METHODS.workspaceTaskFolder, {
  payload: WorkspaceTaskFolderInput,
  success: WorkspaceTaskFolderResult,
  error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
});

const WsWorkspaceSubscribeTaskFoldersRpc = Rpc.make(WS_METHODS.workspaceSubscribeTaskFolders, {
  payload: WorkspaceSubscribeTaskFoldersInput,
  success: WorkspaceTaskFoldersEvent,
  error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsWorkspaceAddTaskFolderRepositoryRpc = Rpc.make(
  WS_METHODS.workspaceAddTaskFolderRepository,
  {
    payload: WorkspaceAddTaskFolderRepositoryInput,
    success: TaskFolder,
    error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  },
);

const WsWorkspaceRemoveTaskFolderRepositoryRpc = Rpc.make(
  WS_METHODS.workspaceRemoveTaskFolderRepository,
  {
    payload: WorkspaceRemoveTaskFolderRepositoryInput,
    success: TaskFolder,
    error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
  },
);

const WsWorkspaceLayoutCommandsRpc = Rpc.make(WS_METHODS.workspaceLayoutCommands, {
  payload: WorkspaceLayoutCommandsInput,
  success: WorkspaceLayoutCommandsResult,
  error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
});

const WsWorkspaceApproveLayoutCommandsRpc = Rpc.make(WS_METHODS.workspaceApproveLayoutCommands, {
  payload: WorkspaceApproveLayoutCommandsInput,
  success: WorkspaceLayoutCommandsResult,
  error: Schema.Union([TaskFolderError, EnvironmentAuthorizationError]),
});

const WsAgentSessionsScanRpc = Rpc.make(WS_METHODS.agentSessionsScan, {
  payload: AgentSessionScanInput,
  success: AgentSessionScanResult,
  error: Schema.Union([AgentSessionScanError, EnvironmentAuthorizationError]),
});

const WsAgentSessionsImportRpc = Rpc.make(WS_METHODS.agentSessionsImport, {
  payload: AgentSessionImportInput,
  success: AgentSessionImportResult,
  error: Schema.Union([
    AgentSessionImportProjectChangedError,
    AgentSessionImportProjectNotFoundError,
    AgentSessionScanError,
    EnvironmentAuthorizationError,
  ]),
});

const WsAssetsCreateUrlRpc = Rpc.make(WS_METHODS.assetsCreateUrl, {
  payload: AssetCreateUrlInput,
  success: AssetCreateUrlResult,
  error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
});

const WsAssetsPersistChatAttachmentsRpc = Rpc.make(WS_METHODS.assetsPersistChatAttachments, {
  payload: PersistChatAttachmentsInput,
  success: PersistChatAttachmentsResult,
  error: Schema.Union([PersistChatAttachmentsError, EnvironmentAuthorizationError]),
});

const WsAttachmentsCreateUploadUrlRpc = Rpc.make(WS_METHODS.attachmentsCreateUploadUrl, {
  payload: AttachmentCreateUploadUrlInput,
  success: AttachmentCreateUploadUrlResult,
  error: Schema.Union([AttachmentUploadSigningKeyError, EnvironmentAuthorizationError]),
});

const WsAttachmentsDeleteRpc = Rpc.make(WS_METHODS.attachmentsDelete, {
  payload: AttachmentDeleteInput,
  error: EnvironmentAuthorizationError,
});

const WsMcpAppsCallToolRpc = Rpc.make(WS_METHODS.mcpAppsCallTool, {
  payload: McpAppCallToolInput,
  success: McpAppCallToolResult,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsToolInfoRpc = Rpc.make(WS_METHODS.mcpAppsToolInfo, {
  payload: McpAppToolInfoInput,
  success: McpAppToolInfo,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsUpdateModelContextRpc = Rpc.make(WS_METHODS.mcpAppsUpdateModelContext, {
  payload: McpAppUpdateModelContextInput,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsMcpAppsReadResourceRpc = Rpc.make(WS_METHODS.mcpAppsReadResource, {
  payload: McpAppReadResourceInput,
  success: McpAppReadResourceResult,
  error: Schema.Union([McpAppRequestError, EnvironmentAuthorizationError]),
});

const WsProviderUploadFeedbackRpc = Rpc.make(WS_METHODS.providerUploadFeedback, {
  payload: ProviderUploadFeedbackInput,
  success: ProviderUploadFeedbackResult,
  error: Schema.Union([ProviderUploadFeedbackError, EnvironmentAuthorizationError]),
});

const WsProviderMcpSignInStartRpc = Rpc.make(WS_METHODS.providerMcpSignInStart, {
  payload: ProviderMcpSignInStartInput,
  success: ProviderMcpSignInStartResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsProviderMcpSignInCompleteRpc = Rpc.make(WS_METHODS.providerMcpSignInComplete, {
  payload: ProviderMcpSignInCompleteInput,
  success: ProviderMcpSignInCompleteResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsMcpGatewayServersRpc = Rpc.make(WS_METHODS.mcpGatewayServers, {
  payload: Schema.Struct({}),
  success: McpGatewayServers,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsMcpServerIconsRpc = Rpc.make(WS_METHODS.mcpServerIcons, {
  payload: Schema.Struct({}),
  success: McpServerIcons,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const WsMcpGatewaySignInStartRpc = Rpc.make(WS_METHODS.mcpGatewaySignInStart, {
  payload: McpGatewayServerInput,
  success: McpGatewaySignInStartResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsMcpGatewaySignInCompleteRpc = Rpc.make(WS_METHODS.mcpGatewaySignInComplete, {
  payload: McpGatewaySignInCompleteInput,
  success: ProviderMcpSignInCompleteResult,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsMcpGatewaySignOutRpc = Rpc.make(WS_METHODS.mcpGatewaySignOut, {
  payload: McpGatewaySignOutInput,
  success: Schema.Void,
  error: Schema.Union([ProviderMcpSignInError, EnvironmentAuthorizationError]),
});

const WsSubscribeVcsBranchRpc = Rpc.make(WS_METHODS.subscribeVcsBranch, {
  payload: VcsStatusInput,
  success: VcsBranchStatus,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsVcsRefreshBranchRpc = Rpc.make(WS_METHODS.vcsRefreshBranch, {
  payload: VcsStatusInput,
  success: Schema.Void,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsSubscribeVcsStatusRpc = Rpc.make(WS_METHODS.subscribeVcsStatus, {
  payload: VcsStatusSubscriptionInput,
  success: VcsStatusStreamEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsVcsPullRpc = Rpc.make(WS_METHODS.vcsPull, {
  payload: VcsPullInput,
  success: VcsPullResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsRefreshStatusRpc = Rpc.make(WS_METHODS.vcsRefreshStatus, {
  payload: Schema.Struct({
    ...VcsStatusInput.fields,
    localOnly: Schema.optional(Schema.Boolean),
    /** Omit the full status body when updates already arrive over `subscribeVcsStatus`. */
    omitResult: Schema.optional(Schema.Boolean),
  }),
  success: VcsRefreshStatusResponse,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsSubscribeWorktreeSetupRpc = Rpc.make(WS_METHODS.subscribeWorktreeSetup, {
  payload: WorktreeSetupSubscribeInput,
  success: WorktreeSetupStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorktreeSetupCancelRpc = Rpc.make(WS_METHODS.worktreeSetupCancel, {
  payload: WorktreeSetupCancelInput,
  success: WorktreeSetupCancelResult,
  error: EnvironmentAuthorizationError,
});

const WsGitRunStackedActionRpc = Rpc.make(WS_METHODS.gitRunStackedAction, {
  payload: GitRunStackedActionInput,
  success: GitActionProgressEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsGitResolvePullRequestRpc = Rpc.make(WS_METHODS.gitResolvePullRequest, {
  payload: GitPullRequestRefInput,
  success: GitResolvePullRequestResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsGitPreparePullRequestThreadRpc = Rpc.make(WS_METHODS.gitPreparePullRequestThread, {
  payload: GitPreparePullRequestThreadInput,
  success: GitPreparePullRequestThreadResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

const WsVcsListRefsRpc = Rpc.make(WS_METHODS.vcsListRefs, {
  payload: VcsListRefsInput,
  success: VcsListRefsResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsCreateWorktreeRpc = Rpc.make(WS_METHODS.vcsCreateWorktree, {
  // Worktrees use the managed folder; required null path preserves compatibility with older servers.
  payload: Schema.Struct({ ...VcsCreateWorktreeInput.fields, path: Schema.Null }),
  success: VcsCreateWorktreeResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsRemoveWorktreeRpc = Rpc.make(WS_METHODS.vcsRemoveWorktree, {
  payload: VcsRemoveWorktreeInput,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsCreateRefRpc = Rpc.make(WS_METHODS.vcsCreateRef, {
  payload: VcsCreateRefInput,
  success: VcsCreateRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsSwitchRefRpc = Rpc.make(WS_METHODS.vcsSwitchRef, {
  payload: VcsSwitchRefInput,
  success: VcsSwitchRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsInitRpc = Rpc.make(WS_METHODS.vcsInit, {
  payload: VcsInitInput,
  error: Schema.Union([VcsError, EnvironmentAuthorizationError]),
});

const WsReviewGetBranchCommitsRpc = Rpc.make(WS_METHODS.reviewGetBranchCommits, {
  payload: ReviewBranchCommitsInput,
  success: ReviewBranchCommitsResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsReviewGetDiffPreviewRpc = Rpc.make(WS_METHODS.reviewGetDiffPreview, {
  payload: ReviewDiffPreviewInput,
  success: ReviewDiffPreviewResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsReviewGetDiffFileContentsRpc = Rpc.make(WS_METHODS.reviewGetDiffFileContents, {
  payload: ReviewDiffFileContentsInput,
  success: ReviewDiffFileContentsResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

const WsTerminalOpenRpc = Rpc.make(WS_METHODS.terminalOpen, {
  payload: TerminalOpenInput,
  success: TerminalSessionSnapshot,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalAttachRpc = Rpc.make(WS_METHODS.terminalAttach, {
  payload: TerminalAttachInput,
  success: TerminalAttachStreamEvent,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsTerminalObserveRpc = Rpc.make(WS_METHODS.terminalObserve, {
  payload: TerminalObserveInput,
  success: TerminalAttachStreamEvent,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsTerminalWriteRpc = Rpc.make(WS_METHODS.terminalWrite, {
  payload: TerminalWriteInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalResizeRpc = Rpc.make(WS_METHODS.terminalResize, {
  payload: TerminalResizeInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalClearRpc = Rpc.make(WS_METHODS.terminalClear, {
  payload: TerminalClearInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsTerminalCloseRpc = Rpc.make(WS_METHODS.terminalClose, {
  payload: TerminalCloseInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

const WsPreviewOpenRpc = Rpc.make(WS_METHODS.previewOpen, {
  payload: PreviewOpenInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewResizeRpc = Rpc.make(WS_METHODS.previewResize, {
  payload: PreviewResizeInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewAdjustRpc = Rpc.make(WS_METHODS.previewAdjust, {
  payload: PreviewAdjustInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewCloseRpc = Rpc.make(WS_METHODS.previewClose, {
  payload: PreviewCloseInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsPreviewListRpc = Rpc.make(WS_METHODS.previewList, {
  payload: PreviewListInput,
  success: PreviewListResult,
  error: EnvironmentAuthorizationError,
});

const WsPreviewClearProfileRpc = Rpc.make(WS_METHODS.previewClearProfile, {
  payload: PreviewClearProfileInput,
  error: Schema.Union([PreviewClearProfileError, EnvironmentAuthorizationError]),
});

const WsPreviewReportProfilesRpc = Rpc.make(WS_METHODS.previewReportProfiles, {
  payload: PreviewReportProfilesInput,
  error: EnvironmentAuthorizationError,
});

const WsPreviewReportStatusRpc = Rpc.make(WS_METHODS.previewReportStatus, {
  payload: PreviewReportStatusInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

const WsSubscribePreviewEventsRpc = Rpc.make(WS_METHODS.subscribePreviewEvents, {
  payload: Schema.Struct({}),
  success: PreviewEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsSubscribeHtmlPreviewThemeRpc = Rpc.make(WS_METHODS.subscribeHtmlPreviewTheme, {
  payload: Schema.Struct({ threadId: ThreadId, theme: HtmlPreviewTheme }),
  success: Schema.Literal(true),
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsPreviewStopLocalServerRpc = Rpc.make(WS_METHODS.previewStopLocalServer, {
  payload: PreviewStopLocalServerInput,
  error: Schema.Union([PreviewStopLocalServerError, EnvironmentAuthorizationError]),
});

const WsSubscribeDiscoveredLocalServersRpc = Rpc.make(WS_METHODS.subscribeDiscoveredLocalServers, {
  payload: Schema.Struct({
    configuredUrls: Schema.optional(ConfiguredLocalServerUrls),
  }),
  success: DiscoveredLocalServerList,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsDeviceTestHostRpc = Rpc.make(WS_METHODS.deviceTestHost, {
  payload: SshDeviceHostConfig,
  success: DeviceHostSummary,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceEasAccountRpc = Rpc.make(WS_METHODS.deviceEasAccount, {
  payload: DeviceEasAccountInput,
  success: DeviceEasAccount,
  error: Schema.Union([DeviceEasAccountError, EnvironmentAuthorizationError]),
});

const WsDeviceSimlockIdentityRpc = Rpc.make(WS_METHODS.deviceSimlockIdentity, {
  payload: DeviceSimlockIdentityInput,
  success: DeviceSimlockIdentity,
  error: Schema.Union([DeviceSimlockIdentityError, EnvironmentAuthorizationError]),
});

const WsDeviceListRpc = Rpc.make(WS_METHODS.deviceList, {
  payload: DeviceListInput,
  success: DeviceServiceState,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceConfigureRpc = Rpc.make(WS_METHODS.deviceConfigure, {
  payload: DeviceConfigureInput,
  success: DeviceServiceState,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceOpenRpc = Rpc.make(WS_METHODS.deviceOpen, {
  payload: DeviceOpenInput,
  success: DeviceSession,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceCloseRpc = Rpc.make(WS_METHODS.deviceClose, {
  payload: DeviceCloseInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceShutdownRpc = Rpc.make(WS_METHODS.deviceShutdown, {
  payload: DeviceShutdownInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceCreateOptionsRpc = Rpc.make(WS_METHODS.deviceCreateOptions, {
  payload: DeviceCreateOptionsInput,
  success: DeviceCreateOptions,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceCreateRpc = Rpc.make(WS_METHODS.deviceCreate, {
  payload: DeviceCreateInput,
  success: DeviceSummary,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceRemoveRpc = Rpc.make(WS_METHODS.deviceRemove, {
  payload: DeviceRemoveInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceDetailRpc = Rpc.make(WS_METHODS.deviceDetail, {
  payload: DeviceDetailInput,
  success: DeviceDetail,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsDeviceActionRpc = Rpc.make(WS_METHODS.deviceAction, {
  payload: DeviceActionInput,
  success: DeviceDetail,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

const WsSubscribeDeviceStateRpc = Rpc.make(WS_METHODS.subscribeDeviceState, {
  payload: Schema.Struct({}),
  success: DeviceServiceState,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsOrchestrationV2DispatchCommandRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
  payload: OrchestrationV2RpcSchemas.dispatchCommand.input,
  success: OrchestrationV2RpcSchemas.dispatchCommand.output,
  error: Schema.Union([OrchestrationV2DispatchCommandError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetTurnDiffRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnDiff, {
  payload: OrchestrationV2RpcSchemas.getTurnDiff.input,
  success: OrchestrationV2RpcSchemas.getTurnDiff.output,
  error: Schema.Union([OrchestrationGetTurnDiffError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetFullThreadDiffRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
  {
    payload: OrchestrationV2RpcSchemas.getFullThreadDiff.input,
    success: OrchestrationV2RpcSchemas.getFullThreadDiff.output,
    error: Schema.Union([OrchestrationGetFullThreadDiffError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2SearchThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThread, {
  payload: OrchestrationV2SearchThreadInput,
  success: OrchestrationV2SearchThreadResult,
  error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2SearchThreadStreamRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  {
    payload: OrchestrationV2SearchThreadInput,
    success: OrchestrationV2SearchThreadResult,
    error: Schema.Union([OrchestrationV2SearchThreadError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SearchThreadsRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThreads, {
  payload: OrchestrationV2SearchThreadsInput,
  success: OrchestrationV2SearchThreadsResult,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetArchivedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  {
    payload: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationV2RpcSchemas.getArchivedShellSnapshot.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetThreadFamilyRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
  payload: OrchestrationV2RpcSchemas.getThreadFamily.input,
  success: OrchestrationV2RpcSchemas.getThreadFamily.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetThreadTitlesRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, {
  payload: OrchestrationV2RpcSchemas.getThreadTitles.input,
  success: OrchestrationV2RpcSchemas.getThreadTitles.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetThreadLinkMetadataRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
  {
    payload: OrchestrationV2RpcSchemas.getThreadLinkMetadata.input,
    success: OrchestrationV2RpcSchemas.getThreadLinkMetadata.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetWorktreeThreadIdsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
  {
    payload: OrchestrationV2RpcSchemas.getWorktreeThreadIds.input,
    success: OrchestrationV2RpcSchemas.getWorktreeThreadIds.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetOlderSettledThreadsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
  {
    payload: OrchestrationV2RpcSchemas.getOlderSettledThreads.input,
    success: OrchestrationV2RpcSchemas.getOlderSettledThreads.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetThreadProjectionRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  {
    payload: OrchestrationV2RpcSchemas.getThreadProjection.input,
    success: OrchestrationV2RpcSchemas.getThreadProjection.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2StopWorkflowRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.stopWorkflow, {
  payload: OrchestrationV2RpcSchemas.stopWorkflow.input,
  success: OrchestrationV2RpcSchemas.stopWorkflow.output,
  error: Schema.Union([OrchestrationV2StopWorkflowError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2ForceStopThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.forceStopThread, {
  payload: OrchestrationV2RpcSchemas.forceStopThread.input,
  success: OrchestrationV2RpcSchemas.forceStopThread.output,
  error: Schema.Union([OrchestrationV2ForceStopThreadError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetWorkflowScriptRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
  {
    payload: OrchestrationV2RpcSchemas.getWorkflowScript.input,
    success: OrchestrationV2RpcSchemas.getWorkflowScript.output,
    error: Schema.Union([OrchestrationGetWorkflowScriptError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetNativeChildWorkRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
  {
    payload: OrchestrationV2RpcSchemas.getNativeChildWork.input,
    success: OrchestrationV2RpcSchemas.getNativeChildWork.output,
    error: Schema.Union([OrchestrationV2GetNativeChildWorkError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetTurnItemRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnItem, {
  payload: OrchestrationV2RpcSchemas.getTurnItem.input,
  success: OrchestrationV2RpcSchemas.getTurnItem.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2LaunchThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.launchThread, {
  payload: OrchestrationV2RpcSchemas.launchThread.input,
  success: OrchestrationV2RpcSchemas.launchThread.output,
  error: Schema.Union([OrchestrationV2ThreadLaunchError, EnvironmentAuthorizationError]),
});

export const WsOrchestrationV2SubscribeShellRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  {
    payload: OrchestrationV2RpcSchemas.subscribeShell.input,
    success: OrchestrationV2RpcSchemas.subscribeShell.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SubscribeThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
  payload: OrchestrationV2RpcSchemas.subscribeThread.input,
  success: OrchestrationV2RpcSchemas.subscribeThread.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsOrchestrationV2SubscribeCommandOutputRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  {
    payload: OrchestrationV2RpcSchemas.subscribeCommandOutput.input,
    success: OrchestrationV2RpcSchemas.subscribeCommandOutput.output,
    error: Schema.Union([OrchestrationV2CommandOutputError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SubscribePromptSuggestionRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
  {
    payload: OrchestrationV2RpcSchemas.subscribePromptSuggestion.input,
    success: OrchestrationV2RpcSchemas.subscribePromptSuggestion.output,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

const WsSubscribeTerminalMetadataRpc = Rpc.make(WS_METHODS.subscribeTerminalMetadata, {
  payload: Schema.Struct({}),
  success: TerminalMetadataStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({
    /** Skip keybinding rules and updates for clients without a keybinding UI. */
    omitKeybindings: Schema.optional(Schema.Boolean),
    /** Send only keybinding rules that differ from defaults when `keybindingsDefaultsDigest` matches. */
    keybindingsOverridesOnly: Schema.optional(Schema.Boolean),
    /** Compiled digest of client default keybindings; mismatches fall back to full keybindings. */
    keybindingsDefaultsDigest: Schema.optional(TrimmedNonEmptyString),
    /** Strip default `ServerSettings` fields (`compactSnapshot` / `settingsPatched`) when `settingsDefaultsDigest` matches. */
    sparseSettings: Schema.optional(Schema.Boolean),
    /** Compiled digest of client default `ServerSettings`; mismatches fall back to full settings. */
    settingsDefaultsDigest: Schema.optional(TrimmedNonEmptyString),
    /** Opt-in protects older clients that reject unknown theme event types. */
    environmentThemes: Schema.optional(Schema.Boolean),
    usageLimitSources: Schema.optional(Schema.Boolean),
    hostPressure: Schema.optional(Schema.Boolean),
    /** Advertise client handling before the server offers /usage-limits, or older clients send it as a prompt. */
    usageLimitsCommand: Schema.optional(Schema.Boolean),
    /** Omit per-cwd provider snapshots; the client fetches its cwd through `server.refreshProviders`. */
    workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
    /** With on-demand snapshots, also omit machine slash commands and skills a cwd snapshot replaces. */
    providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
    /**
     * With on-demand catalogs, send a `catalogDigest` in place of the machine slash command names
     * and skills. The client keeps the lists it holds and loads new ones with a cwd snapshot.
     */
    providerCatalogDigests: Schema.optional(Schema.Boolean),
    /** Send provider changes as `providerStatusDeltas`; older clients reject the event type. */
    providerStatusDeltas: Schema.optional(Schema.Boolean),
    /**
     * Send model option descriptors that repeat once, in `modelCapabilityProfiles`, with the models
     * pointing at them by `optionProfileId`. A snapshot that uses it arrives as `compactSnapshot`.
     */
    modelCapabilityProfiles: Schema.optional(Schema.Boolean),
    /** Send late open/endpoint discovery as `discoveryUpdated`; older clients reject the event type. */
    discoveryDeltas: Schema.optional(Schema.Boolean),
    /** Send checkedAt-only provider and usage-limit polls as `checkStampsUpdated`; older clients reject the event type. */
    checkStampDeltas: Schema.optional(Schema.Boolean),
  }),
  success: ServerConfigStreamEvent,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorkflowsSubscribeRpc = Rpc.make(WS_METHODS.workflowsSubscribe, {
  payload: WorkflowRunsSubscribeInput,
  success: WorkflowRunsUpdate,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorkflowsCountsRpc = Rpc.make(WS_METHODS.workflowsCounts, {
  payload: WorkflowRunsSubscribeInput,
  success: WorkflowCounts,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorkflowsGetRpc = Rpc.make(WS_METHODS.workflowsGet, {
  payload: WorkflowRunGetInput,
  success: WorkflowRunDetail,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsAboutRpc = Rpc.make(WS_METHODS.workflowsAbout, {
  payload: WorkflowRunsAboutInput,
  success: WorkflowRunsAbout,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsAnswerRpc = Rpc.make(WS_METHODS.workflowsAnswer, {
  payload: WorkflowAnswerInput,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsResumeRpc = Rpc.make(WS_METHODS.workflowsResume, {
  payload: WorkflowRunResumeInput,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsCancelRpc = Rpc.make(WS_METHODS.workflowsCancel, {
  payload: WorkflowRunCancelInput,
  error: Schema.Union([WorkflowRequestError, EnvironmentAuthorizationError]),
});

const WsWorkflowsGetDefinitionRpc = Rpc.make(WS_METHODS.workflowsGetDefinition, {
  payload: WorkflowDefinitionGetInput,
  success: WorkflowDefinitionFiles,
  error: EnvironmentAuthorizationError,
});

const WsWorkflowsSaveDefinitionRpc = Rpc.make(WS_METHODS.workflowsSaveDefinition, {
  payload: WorkflowDefinitionSaveInput,
  success: WorkflowDefinitionChangeResult,
  error: EnvironmentAuthorizationError,
});

const WsWorkflowsDeleteDefinitionRpc = Rpc.make(WS_METHODS.workflowsDeleteDefinition, {
  payload: WorkflowDefinitionDeleteInput,
  success: WorkflowDefinitionChangeResult,
  error: EnvironmentAuthorizationError,
});

const WsScheduledTasksSubscribeRpc = Rpc.make(WS_METHODS.scheduledTasksSubscribe, {
  payload: ScheduledTaskListInput,
  success: ScheduledTaskListResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsScheduledTasksUpsertRpc = Rpc.make(WS_METHODS.scheduledTasksUpsert, {
  payload: ScheduledTaskUpsertInput,
  success: ScheduledTaskMutationResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksSetEnabledRpc = Rpc.make(WS_METHODS.scheduledTasksSetEnabled, {
  payload: ScheduledTaskSetEnabledInput,
  success: ScheduledTaskMutationResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksDeleteRpc = Rpc.make(WS_METHODS.scheduledTasksDelete, {
  payload: ScheduledTaskDeleteInput,
  success: ScheduledTaskDeleteResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksRunNowRpc = Rpc.make(WS_METHODS.scheduledTasksRunNow, {
  payload: ScheduledTaskRunNowInput,
  success: ScheduledTaskRunNowResult,
  error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksRotateWebhookTokenRpc = Rpc.make(
  WS_METHODS.scheduledTasksRotateWebhookToken,
  {
    payload: ScheduledTaskRotateWebhookTokenInput,
    success: ScheduledTaskMutationResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsGuestShareCreateRpc = Rpc.make(WS_METHODS.guestShareCreate, {
  payload: GuestShareCreateInput,
  success: GuestShareCreateResult,
  error: Schema.Union([GuestShareCreateError, EnvironmentAuthorizationError]),
});

const WsSecretsAnswerRequestRpc = Rpc.make(WS_METHODS.secretsAnswerRequest, {
  payload: SecretRequestAnswerInput,
  error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
});

const WsAgentFeedbackAnswerRequestRpc = Rpc.make(WS_METHODS.agentFeedbackAnswerRequest, {
  payload: AgentFeedbackAnswerInput,
  error: Schema.Union([AgentFeedbackRequestError, EnvironmentAuthorizationError]),
});

const WsAgentFeedbackListRpc = Rpc.make(WS_METHODS.agentFeedbackList, {
  payload: AgentFeedbackListInput,
  success: AgentFeedbackListResult,
  error: Schema.Union([AgentFeedbackLogError, EnvironmentAuthorizationError]),
});

const WsAgentFeedbackClearRpc = Rpc.make(WS_METHODS.agentFeedbackClear, {
  payload: AgentFeedbackClearInput,
  success: AgentFeedbackClearResult,
  error: Schema.Union([AgentFeedbackLogError, EnvironmentAuthorizationError]),
});

const WsScheduledTasksListWebhookDeliveriesRpc = Rpc.make(
  WS_METHODS.scheduledTasksListWebhookDeliveries,
  {
    payload: ScheduledTaskListWebhookDeliveriesInput,
    success: ScheduledTaskListWebhookDeliveriesResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsScheduledTasksGetWebhookDeliveryRpc = Rpc.make(
  WS_METHODS.scheduledTasksGetWebhookDelivery,
  {
    payload: ScheduledTaskGetWebhookDeliveryInput,
    success: ScheduledTaskGetWebhookDeliveryResult,
    error: Schema.Union([ScheduledTaskError, EnvironmentAuthorizationError]),
  },
);

const WsSubscribeAuthAccessRpc = Rpc.make(WS_METHODS.subscribeAuthAccess, {
  payload: Schema.Struct({}),
  success: AuthAccessStreamEvent,
  error: Schema.Union([AuthAccessStreamError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSubscribeResourceTelemetryRpc = Rpc.make(WS_METHODS.subscribeResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetrySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export class RpcScopeAuthorization extends RpcMiddleware.Service<RpcScopeAuthorization>()(
  "harpia/contracts/RpcScopeAuthorization",
  { error: EnvironmentAuthorizationError },
) {}

export const WsRpcGroup = RpcGroup.make(
  WsIssuesListRpc,
  WsIssuesSummariesRpc,
  WsIssuesDetailRpc,
  WsIssuesCommentsRpc,
  WsIssuesTemplatesRpc,
  WsIssuesCandidatesRpc,
  WsIssuesLinkedThreadsRpc,
  WsIssuesCreateRpc,
  WsIssuesCommentRpc,
  WsIssuesUpdateRpc,
  WsIssuesSetStateRpc,
  WsIssuesReactRpc,
  WsIssueTrackersListRpc,
  WsIssueTrackersConnectRpc,
  WsIssueTrackersBindProjectRpc,
  WsGuestShareCreateRpc,
  WsServerProbeRpc,
  WsServerGetConfigRpc,
  WsServerRefreshProvidersRpc,
  WsToolsListRpc,
  WsToolsAgentMcpServersRpc,
  WsServerUpdateProviderRpc,
  WsProviderConsumeResetCreditRpc,
  WsProviderAuthStartRpc,
  WsProviderAuthCompleteRpc,
  WsChatGptReconnectProfileRpc,
  WsChatGptImportProfileRpc,
  WsChatGptHandoffSubscribeRpc,
  WsProviderAuthRespondRpc,
  WsProviderAuthCancelRpc,
  WsProviderAuthRemoveMethodRpc,
  WsProviderAuthLogoutRpc,
  WsProviderAuthSubscribeRpc,
  WsProviderInstallStartRpc,
  WsProviderInstallCancelRpc,
  WsProviderInstallSubscribeRpc,
  WsProviderInstallRemoveRpc,
  WsServerUpdateServerRpc,
  WsServerGetNpmReleaseRpc,
  WsServerUpdateServerWithProgressRpc,
  WsServerCommitDesktopUpdateRpc,
  WsServerUpsertKeybindingRpc,
  WsServerRemoveKeybindingRpc,
  WsServerRunStorageCleanupRpc,
  WsServerGetStorageCleanupReportRpc,
  WsServerGetDatabaseStorageRpc,
  WsServerGetSettingsRpc,
  WsServerReclaimDatabaseSpaceRpc,
  WsServerUpdateSettingsRpc,
  WsPeerLinksListRpc,
  WsPeerLinksNamesRpc,
  WsThreadHandoffOptionsRpc,
  WsThreadHandoffStartRpc,
  WsThreadHandoffCancelRpc,
  WsThreadHandoffAdoptRpc,
  WsPeerLinksLinkRpc,
  WsPeerLinksUnlinkRpc,
  WsPeerLinksAnswerRequestRpc,
  WsPeerLinksSubscribeThreadRpc,
  WsPeerLinksThreadHistoryPageRpc,
  WsPeerLinksThreadItemRpc,
  WsPeerLinksPairClientRpc,
  WsPeerLinksPairLinkRpc,
  WsServerDiscoverSourceControlRpc,
  WsServerCheckSecretSourceRpc,
  WsVaultGetSnapshotRpc,
  WsVaultUpsertSecretRpc,
  WsVaultDeleteSecretRpc,
  WsVaultRevealSecretRpc,
  WsVaultImportDotEnvRpc,
  WsVaultUpsertApiKeyRpc,
  WsVaultDeleteApiKeyRpc,
  WsVaultExecuteHttpRpc,
  WsVaultUpsertCliProfileRpc,
  WsVaultDeleteCliProfileRpc,
  WsVaultRunCliRpc,
  WsVaultRunWithSecretsRpc,
  WsVaultUpdateShieldConfigRpc,
  WsVaultCheckShieldPathRpc,
  WsVaultUpdateSudoConfigRpc,
  WsVaultSetSudoPasswordRpc,
  WsVaultExecuteSudoRpc,
  WsVaultCreateGrantRpc,
  WsVaultRevokeGrantRpc,
  WsVaultListAuditRpc,
  WsVaultRotateKeyRpc,
  WsVaultUpsertWebCredentialRpc,
  WsVaultDeleteWebCredentialRpc,
  WsVaultStartPasskeyRegistrationRpc,
  WsVaultCancelPasskeyRegistrationRpc,
  WsVaultRevokePasskeyRpc,
  WsVaultDeletePasskeyRpc,
  WsVaultSubscribeSsoChallengesRpc,
  WsVaultRespondSsoChallengeRpc,
  WsVaultStartCliSsoLoginRpc,
  WsVaultDiscoverLocalClisRpc,
  WsVaultPreviewTotpCodeRpc,
  WsSecurityGetAuditLogRpc,
  WsSecurityVerifyAuditLogRpc,
  WsSecurityExportAuditLogRpc,
  WsPolicyGetSnapshotRpc,
  WsPolicyUpsertRuleRpc,
  WsPolicyDeleteRuleRpc,
  WsPolicyUpdatePeerGuardRpc,
  WsPolicyEvaluateActionRpc,
  WsPolicyDecideApprovalRpc,
  WsPolicyCheckGuardHookRpc,
  WsPolicyInstallGuardHookRpc,
  WsPolicyUninstallGuardHookRpc,
  WsGlobalRulesGetSnapshotRpc,
  WsGlobalRulesSaveContentRpc,
  WsGlobalRulesSyncTargetsRpc,
  WsGlobalRulesUpdatePreferencesRpc,
  WsGlobalRulesRestoreBackupRpc,
  WsHooksWorkflowsGetSnapshotRpc,
  WsHooksWorkflowsUpsertHookRpc,
  WsHooksWorkflowsDeleteHookRpc,
  WsHooksWorkflowsToggleAntigravityGroupRpc,
  WsHooksWorkflowsReadWorkflowRpc,
  WsHooksWorkflowsSaveWorkflowRpc,
  WsHooksWorkflowsDeleteWorkflowRpc,
  WsHooksWorkflowsSyncBuiltinGuardsRpc,
  WsAiMemoryGetSnapshotRpc,
  WsAiMemoryUpdateConfigRpc,
  WsAiMemoryTestConnectionRpc,
  WsAiMemorySetProjectLinkRpc,
  WsAiMemoryResolveProjectLinkRpc,
  WsAiMemoryQueryRpc,
  WsAiMemoryRecentRpc,
  WsAiMemoryReadPageRpc,
  WsCodeGraphGetSnapshotRpc,
  WsCodeGraphUpdateConfigRpc,
  WsCodeGraphCheckStatusRpc,
  WsCodeGraphInstallBinaryRpc,
  WsCodeGraphIndexRpc,
  WsCodeGraphSyncRpc,
  WsCodeGraphCancelQueueRpc,
  WsCodeGraphRemoveIndexRpc,
  WsCodeGraphSubscribeStatusRpc,
  WsWakaTimeGetSnapshotRpc,
  WsWakaTimeUpdateConfigRpc,
  WsWakaTimeTestConnectionRpc,
  WsWakaTimeRecordHeartbeatRpc,
  WsWakaTimeFlushQueueRpc,
  WsWakaTimeRefreshTodayRpc,
  WsCollabStatusRpc,
  WsCollabConnectRpc,
  WsCollabDisconnectRpc,
  WsCollabExportBackupKeyRpc,
  WsCollabRestoreBackupKeyRpc,
  WsCollabListMembersRpc,
  WsCollabCreateInviteRpc,
  WsCollabListInvitesRpc,
  WsCollabRevokeInviteRpc,
  WsCollabRevokeMemberRpc,
  WsCollabListThreadsRpc,
  WsCollabCreateThreadRpc,
  WsCollabAddMemberRpc,
  WsCollabGetThreadRpc,
  WsCollabPublishRevisionRpc,
  WsCollabSendMessageRpc,
  WsCollabCreatePinRpc,
  WsCollabReplyPinRpc,
  WsCollabSetPinStatusRpc,
  WsCollabSetVerdictRpc,
  WsCollabHostStatusRpc,
  WsCollabHostStartRpc,
  WsCollabHostStopRpc,
  WsCollabSubscribeRpc,
  WsStudioContextualDbRpc,
  WsServerSearchAcpRegistryRpc,
  WsServerPrepareAcpRegistryAgentRpc,
  WsServerUninstallAcpRegistryManagedBinaryRpc,
  WsServerAcceptAcpRegistryUrlAuthRpc,
  WsServerListAcpRegistrySessionsRpc,
  WsServerImportAcpRegistrySessionRpc,
  WsServerDeleteAcpRegistrySessionRpc,
  WsServerListAcpRegistryProvidersRpc,
  WsServerGetProviderRuntimeModeLimitsRpc,
  WsServerSetAcpRegistryProviderRpc,
  WsServerDisableAcpRegistryProviderRpc,
  WsServerLogoutAcpRegistryRpc,
  WsServerGetTraceDiagnosticsRpc,
  WsServerGetProcessDiagnosticsRpc,
  WsServerGetHostResourcesRpc,
  WsServerGetProcessResourceHistoryRpc,
  WsServerGetResourceTelemetryHistoryRpc,
  WsServerRetryResourceTelemetryRpc,
  WsServerCheckOtlpEndpointRpc,
  WsServerListTextGeneratorModelsRpc,
  WsServerPrepareTriageRpc,
  WsServerGetUsageSummaryRpc,
  WsServerRefreshUsageRatesRpc,
  WsServerSignalProcessRpc,
  WsWorkflowsSubscribeRpc,
  WsWorkflowsCountsRpc,
  WsWorkflowsGetRpc,
  WsWorkflowsAboutRpc,
  WsWorkflowsAnswerRpc,
  WsWorkflowsResumeRpc,
  WsWorkflowsCancelRpc,
  WsWorkflowsGetDefinitionRpc,
  WsWorkflowsSaveDefinitionRpc,
  WsWorkflowsDeleteDefinitionRpc,
  WsScheduledTasksSubscribeRpc,
  WsScheduledTasksUpsertRpc,
  WsScheduledTasksSetEnabledRpc,
  WsScheduledTasksDeleteRpc,
  WsScheduledTasksRunNowRpc,
  WsScheduledTasksRotateWebhookTokenRpc,
  WsSecretsAnswerRequestRpc,
  WsAgentFeedbackAnswerRequestRpc,
  WsAgentFeedbackListRpc,
  WsAgentFeedbackClearRpc,
  WsScheduledTasksListWebhookDeliveriesRpc,
  WsScheduledTasksGetWebhookDeliveryRpc,
  WsServerReportClientActivityRpc,
  WsCloudGetRelayClientStatusRpc,
  WsCloudInstallRelayClientRpc,
  WsPullRequestsListRpc,
  WsPullRequestsListStatsRpc,
  WsPullRequestsFilterOptionsRpc,
  WsPullRequestsSummaryRpc,
  WsPullRequestsRoutingRpc,
  WsPullRequestsRoutingIdentityRpc,
  WsPullRequestsStackRpc,
  WsPullRequestsLinkedThreadsRpc,
  WsPullRequestsDetailRpc,
  WsPullRequestsPreviewRpc,
  WsPullRequestsChecksRpc,
  WsPullRequestsActivityRpc,
  WsPullRequestsReviewGuideRpc,
  WsPullRequestsGenerateReviewGuideRpc,
  WsPullRequestsThreadCommentsRpc,
  WsPullRequestsDiffFileContentsRpc,
  WsPullRequestsFilesViewedRpc,
  WsPullRequestsChangeBreakdownRpc,
  WsPullRequestsSetFilesViewedRpc,
  WsPullRequestsRunActionRpc,
  WsPullRequestsUpdateRpc,
  WsPullRequestsCommentRpc,
  WsPullRequestsUpdateCommentRpc,
  WsPullRequestsSubmitReviewRpc,
  WsPullRequestsReplyToThreadRpc,
  WsPullRequestsSetThreadResolutionRpc,
  WsPullRequestsSetReactionRpc,
  WsPullRequestsInvalidateRpc,
  WsPullRequestsReportStateRpc,
  WsPullRequestsSubscribeRefreshesRpc,
  WsPullRequestsSubscribeLinkedThreadRefreshesRpc,
  WsPullRequestsReviewerCandidatesRpc,
  WsPullRequestsRequestReviewersRpc,
  WsPullRequestsLabelCandidatesRpc,
  WsPullRequestsSetLabelsRpc,
  WsSourceControlLookupRepositoryRpc,
  WsSourceControlCloneRepositoryRpc,
  WsSourceControlPublishRepositoryRpc,
  WsSourceControlSignInStartRpc,
  WsSourceControlSignInWaitRpc,
  WsSourceControlSignInCancelRpc,
  WsSourceControlAppAccessRpc,
  WsSourceControlStarredRpc,
  WsSourceControlStarRpc,
  WsProjectCloneStartRpc,
  WsProjectCloneCancelRpc,
  WsProjectCloneRetryRpc,
  WsSubscribeProjectClonesRpc,
  WsProjectsListEntriesRpc,
  WsProjectsListIgnoredFilesRpc,
  WsProjectsReadFileRpc,
  WsProjectsSearchContentsRpc,
  WsProjectsSearchEntriesRpc,
  WsProjectsEnsureScratchRpc,
  WsProjectsCreateNewRpc,
  WsProjectsCreateFromThreadRpc,
  WsThreadsMoveWorkspaceRpc,
  WsProjectsWriteFileRpc,
  WsProjectsMutateRpc,
  WsShellOpenInEditorRpc,
  WsFilesystemBrowseRpc,
  WsWorkspaceListFoldersRpc,
  WsWorkspaceScanFoldersRpc,
  WsWorkspaceTaskFolderRpc,
  WsWorkspaceSubscribeTaskFoldersRpc,
  WsWorkspaceAddTaskFolderRepositoryRpc,
  WsWorkspaceRemoveTaskFolderRepositoryRpc,
  WsWorkspaceLayoutCommandsRpc,
  WsWorkspaceApproveLayoutCommandsRpc,
  WsFilesystemGetMetadataRpc,
  WsAgentSessionsScanRpc,
  WsAgentSessionsImportRpc,
  WsAssetsCreateUrlRpc,
  WsAssetsPersistChatAttachmentsRpc,
  WsAttachmentsCreateUploadUrlRpc,
  WsAttachmentsDeleteRpc,
  WsMcpAppsCallToolRpc,
  WsMcpAppsToolInfoRpc,
  WsMcpAppsReadResourceRpc,
  WsMcpAppsUpdateModelContextRpc,
  WsProviderUploadFeedbackRpc,
  WsProviderMcpSignInStartRpc,
  WsProviderMcpSignInCompleteRpc,
  WsMcpGatewayServersRpc,
  WsMcpServerIconsRpc,
  WsMcpGatewaySignInStartRpc,
  WsMcpGatewaySignInCompleteRpc,
  WsMcpGatewaySignOutRpc,
  WsMcpServerProbeRpc,
  WsPluginsOverviewRpc,
  WsPluginsAddSourceRpc,
  WsPluginsSyncSourceRpc,
  WsPluginsRemoveSourceRpc,
  WsPluginsInstallRpc,
  WsPluginsUninstallRpc,
  WsPluginsToggleRpc,
  WsPluginsAddSkillRpc,
  WsPluginsUpdateSkillRpc,
  WsPluginsRemoveSkillRpc,
  WsPluginsToggleSkillRpc,
  WsPluginsSetSkillModeRpc,
  WsPluginsSetPluginSkillsModeRpc,
  WsPluginsReadSkillRpc,
  WsSubscribeVcsStatusRpc,
  WsSubscribeVcsBranchRpc,
  WsVcsRefreshBranchRpc,
  WsSubscribeWorktreeSetupRpc,
  WsWorktreeSetupCancelRpc,
  WsVcsPullRpc,
  WsVcsRefreshStatusRpc,
  WsGitRunStackedActionRpc,
  WsGitResolvePullRequestRpc,
  WsGitPreparePullRequestThreadRpc,
  WsVcsListRefsRpc,
  WsVcsCreateWorktreeRpc,
  WsVcsRemoveWorktreeRpc,
  WsVcsCreateRefRpc,
  WsVcsSwitchRefRpc,
  WsVcsInitRpc,
  WsReviewGetBranchCommitsRpc,
  WsReviewGetDiffPreviewRpc,
  WsReviewGetDiffFileContentsRpc,
  WsTerminalOpenRpc,
  WsTerminalAttachRpc,
  WsTerminalObserveRpc,
  WsTerminalWriteRpc,
  WsTerminalResizeRpc,
  WsTerminalClearRpc,
  WsTerminalCloseRpc,
  WsSubscribeTerminalMetadataRpc,
  WsPreviewOpenRpc,
  WsPreviewResizeRpc,
  WsPreviewAdjustRpc,
  WsPreviewCloseRpc,
  WsPreviewListRpc,
  WsPreviewClearProfileRpc,
  WsPreviewReportProfilesRpc,
  WsPreviewReportStatusRpc,
  WsSubscribePreviewEventsRpc,
  WsSubscribeHtmlPreviewThemeRpc,
  WsPreviewStopLocalServerRpc,
  WsSubscribeDiscoveredLocalServersRpc,
  WsDeviceConfigureRpc,
  WsDeviceListRpc,
  WsDeviceTestHostRpc,
  WsDeviceEasAccountRpc,
  WsDeviceSimlockIdentityRpc,
  WsDeviceOpenRpc,
  WsDeviceCloseRpc,
  WsDeviceShutdownRpc,
  WsDeviceCreateOptionsRpc,
  WsDeviceCreateRpc,
  WsDeviceRemoveRpc,
  WsDeviceDetailRpc,
  WsDeviceActionRpc,
  WsSubscribeDeviceStateRpc,
  WsSubscribeServerConfigRpc,
  WsSubscribeServerLifecycleRpc,
  WsSubscribeAuthAccessRpc,
  WsSubscribeResourceTelemetryRpc,
  WsServerTelemetryOverviewRpc,
  WsServerTelemetrySearchActionsRpc,
  WsServerTelemetryActionDetailRpc,
  WsServerTelemetrySessionTimelineRpc,
  WsServerTelemetryCostRpc,
  WsServerTelemetryListScopesRpc,
  WsServerTelemetryCreateScopeRpc,
  WsServerTelemetryScopeReportRpc,
  WsServerTelemetryExportAtelRpc,
  WsServerTelemetryExportAtelLocalRpc,
  WsOrchestrationV2DispatchCommandRpc,
  WsOrchestrationV2GetWorkflowScriptRpc,
  WsOrchestrationV2GetNativeChildWorkRpc,
  WsOrchestrationV2StopWorkflowRpc,
  WsOrchestrationV2ForceStopThreadRpc,
  WsOrchestrationV2GetTurnItemRpc,
  WsOrchestrationV2GetTurnDiffRpc,
  WsOrchestrationV2GetFullThreadDiffRpc,
  WsOrchestrationV2SearchThreadsRpc,
  WsOrchestrationV2SearchThreadRpc,
  WsOrchestrationV2SearchThreadStreamRpc,
  WsOrchestrationV2GetArchivedShellSnapshotRpc,
  WsOrchestrationV2GetThreadFamilyRpc,
  WsOrchestrationV2GetThreadTitlesRpc,
  WsOrchestrationV2GetThreadLinkMetadataRpc,
  WsOrchestrationV2GetWorktreeThreadIdsRpc,
  WsOrchestrationV2GetOlderSettledThreadsRpc,
  WsOrchestrationV2GetThreadProjectionRpc,
  WsOrchestrationV2LaunchThreadRpc,
  WsOrchestrationV2SubscribeShellRpc,
  WsOrchestrationV2SubscribeThreadRpc,
  WsOrchestrationV2SubscribeCommandOutputRpc,
  WsOrchestrationV2SubscribePromptSuggestionRpc,
  WsEmailStatusRpc,
  WsEmailConfigureRpc,
  WsEmailTestRpc,
  WsEmailDisconnectRpc,
  WsEmailSetDefaultRpc,
).middleware(RpcScopeAuthorization);
