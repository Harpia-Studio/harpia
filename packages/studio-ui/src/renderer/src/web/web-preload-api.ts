import type { PreloadApi } from '../../../preload/api-types'
import type { StatsSummary } from '../../../shared/diagnostics/process-stats-types'
import { createLazyPreloadNamespace } from './preload-api/lazy-preload-namespace'
import { createRateLimitsApi } from './preload-api/agents/web-rate-limits-api'
import { createWebE2EApi } from './preload-api/app/web-e2e-api'
import { createWebAgentStatusApi } from './preload-api/agents/web-agent-status-api'
import { createWebAppApi } from './preload-api/app/web-app-api'
import { createWebDiagnosticsApi } from './preload-api/diagnostics/web-diagnostics-api'
import { withFallback } from './preload-api/web-fallback-api'
import { createWebGithubCacheApi } from './preload-api/github/web-github-cache-api'
import { createWebKeybindingsApi } from './preload-api/keybindings/web-keybindings-api'
import { createWebMobileApi } from './preload-api/host-capabilities/web-mobile-api'
import { createWebNativeChatApi } from './preload-api/agents/web-native-chat-api'
import { createWebOnboardingApi } from './preload-api/app/web-onboarding-api'
import { createWebOrcaProfilesApi } from './preload-api/app/web-orca-profiles-api'
import { createWebPlatformApi } from './preload-api/host-capabilities/web-platform-api'
import { createReposApi } from './preload-api/workspaces/web-repositories-api'
import { createRuntimeNamespaceApi } from './preload-api/web-review-api'
import { callRuntimeResult } from './runtime/client/web-runtime-calls'
import { createWebRuntimeApi } from './preload-api/runtime/web-runtime-api'
import { createRuntimeEnvironmentsApi } from './preload-api/runtime/web-runtime-environments-api'
import { webRuntimeState } from './runtime/client/web-runtime-session'
import { createWebSettingsApi } from './preload-api/preferences/web-settings-api'
import { createWebStarNagApi } from './preload-api/app/web-star-nag-api'
import { createWebTelemetryApi } from './preload-api/diagnostics/web-telemetry-api'
import { createPtyApi, createSshApi } from './preload-api/host-capabilities/web-terminal-api'
import { createWebUiApi } from './preload-api/preferences/web-ui-api'
import { createWebWorkspacePortsApi } from './preload-api/host-capabilities/web-workspace-ports-api'
import { createWebWorkspaceSessionApi } from './preload-api/workspaces/web-workspace-session-api'
import { createWorktreesApi } from './preload-api/workspaces/web-worktrees-api'
import { readStoredWebRuntimeEnvironment } from './pairing/web-runtime-environment'

const USAGE_PROVIDER_KEYS = [
  'getScanState',
  'setEnabled',
  'refresh',
  'getSnapshot',
  'getSummary',
  'getDaily',
  'getBreakdown',
  'getRecentSessions'
] as const

export function installWebPreloadApi(): void {
  webRuntimeState.activeEnvironment = readStoredWebRuntimeEnvironment()
  const webWindow = window as unknown as { __ORCA_WEB_CLIENT__?: boolean }
  webWindow.__ORCA_WEB_CLIENT__ = true
  window.api = withFallback(createWebPreloadApi(), []) as PreloadApi
}

export function createWebPreloadApi(): Omit<Partial<PreloadApi>, 'settings' | 'plugins' | 'speech'> & {
  settings: Partial<PreloadApi['settings']>
  plugins: Partial<PreloadApi['plugins']>
  speech: Partial<PreloadApi['speech']>
} {
  return {
    ...createWebAppApi(),
    ...createWebStarNagApi(),
    ...createWebPlatformApi(),
    ...createWebWorkspacePortsApi(),
    linkPreview: createLazyPreloadNamespace({
      keys: ['get'],
      load: () =>
        import('./preload-api/browser/web-link-preview-api').then((m) => m.createWebLinkPreviewApi())
    }),
    ...createWebOrcaProfilesApi(),
    ...createWebE2EApi(),
    ...createWebSettingsApi(),
    keybindings: createWebKeybindingsApi(),
    ui: createWebUiApi(),
    plugins: createLazyPreloadNamespace({
      keys: [
        'getAutoUpdateState',
        'takeUpdateReviewNotices',
        'takeRequiredPluginFailures',
        'getInstallCounts'
      ],
      load: () =>
        import('./preload-api/host-capabilities/web-plugins-api').then((m) => m.createWebPluginsApi())
    }),
    ...createWebDiagnosticsApi(),
    ...createWebWorkspaceSessionApi(),
    ...createWebOnboardingApi(),
    ...createWebGithubCacheApi(),
    runtime: createWebRuntimeApi(),
    nativeChat: createWebNativeChatApi(),
    speech: createLazyPreloadNamespace({
      keys: [
        'startDictation',
        'feedAudio',
        'stopDictation',
        'cancelDictation',
        'onPartialTranscript',
        'onFinalTranscript',
        'onSpeechPending',
        'onStopped',
        'onError'
      ],
      load: () =>
        import('./preload-api/agents/web-speech-api').then((m) => m.createWebSpeechApi())
    }),
    runtimeEnvironments: createRuntimeEnvironmentsApi(),
    repos: createReposApi(),
    worktrees: createWorktreesApi(),
    workspaceCleanup: createLazyPreloadNamespace({
      keys: [
        'scan',
        'cancelScan',
        'getCachedScan',
        'dismiss',
        'clearDismissals',
        'beginRemovalSnapshotPruneBatch',
        'recordRemovalSnapshotPrune',
        'finishRemovalSnapshotPruneBatch',
        'onRunFinished'
      ],
      undefinedKeys: [
        'beginRemovalSnapshotPruneBatch',
        'recordRemovalSnapshotPrune',
        'finishRemovalSnapshotPruneBatch'
      ],
      load: () =>
        import('./preload-api/workspaces/web-workspace-cleanup-api').then((m) =>
          m.createWorkspaceCleanupApi()
        )
    }),
    fs: createLazyPreloadNamespace({
      keys: [
        'prepareDroppedPaths',
        'saveConvertedImage',
        'discardConvertedImages',
        'readFileChunk',
        'readDir',
        'grantRuntimeFilePreview',
        'readPreviewRange',
        'readFile',
        'readLocalLogTail',
        'startLocalLogTail',
        'stopLocalLogTail',
        'onLocalLogTailChanged',
        'downloadFile',
        'downloadFolder',
        'saveDownloadedFile',
        'startDownloadedFile',
        'appendDownloadedFileChunk',
        'finishDownloadedFile',
        'cancelDownloadedFile',
        'listMarkdownDocuments',
        'writeFile',
        'createFile',
        'createDir',
        'rename',
        'copy',
        'deletePath',
        'stat',
        'pathExists',
        'listFiles',
        'cancelListFiles',
        'cancelSearch',
        'search',
        'importExternalPaths',
        'stageExternalPathsForRuntimeUpload',
        'uploadExternalFileToRuntime',
        'resolveDroppedPathsForAgent',
        'uploadPathsToAgentSessionAttachments',
        'findSymlinkBelowRoot',
        'watchWorktree',
        'unwatchWorktree',
        'onFsChanged',
        'onWatchPaused'
      ],
      load: () =>
        import('./preload-api/filesystem/web-filesystem-api').then((m) => m.createFileApi())
    }),
    git: createLazyPreloadNamespace({
      keys: [
        'status',
        'cancelStatus',
        'setStatusUpstreamRefWatch',
        'submoduleStatus',
        'checkIgnored',
        'atRiskLocalFiles',
        'cancelAtRiskLocalFiles',
        'findHugeFoldersToIgnore',
        'appendGitignore',
        'refs',
        'history',
        'blame',
        'mutationInFlight',
        'conflictOperation',
        'abortMerge',
        'abortRebase',
        'continueRebase',
        'rebaseAutoStash',
        'diff',
        'branchCompare',
        'commitCompare',
        'upstreamStatus',
        'fetch',
        'syncFork',
        'push',
        'pull',
        'fastForward',
        'rebaseFromBase',
        'branchDiff',
        'commitDiff',
        'commit',
        'createBranch',
        'sequencerContinue',
        'sequencerAbort',
        'cherryPick',
        'revert',
        'completeMerge',
        'generateCommitMessage',
        'discoverCommitMessageModels',
        'cancelGenerateCommitMessage',
        'generatePullRequestFields',
        'cancelGeneratePullRequestFields',
        'stage',
        'resolveConflict',
        'bulkStage',
        'unstage',
        'bulkUnstage',
        'discard',
        'bulkDiscard',
        'remoteFileUrl',
        'remoteCommitUrl'
      ],
      load: () => import('./preload-api/git/web-git-api').then((m) => m.createGitApi())
    }),
    browser: createLazyPreloadNamespace({
      keys: [
        'preparePageAttach',
        'reportGuestVisibility',
        'refuseGuestIdleDiscard',
        'onGuestIdleDiscardDue',
        'reserveGuestDiscard',
        'acknowledgeGuestRemoval',
        'wakeClientPage',
        'registerGuest',
        'isGuestRegistered',
        'repairGuestRegistration',
        'unregisterGuest',
        'getGuestDiscardProtection',
        'onGuestDiscardProtectionChanged',
        'openDevTools',
        'setViewportOverride',
        'reportViewportScrollState',
        'setAnnotationViewportBridge',
        'publishClientPageMetadata',
        'onGuestLoadFailed',
        'onCertificateFailureChanged',
        'onPasskeyRequestChanged',
        'listPasskeyRequests',
        'cancelPasskeyRequest',
        'proceedCertificate',
        'onPermissionDenied',
        'onPopup',
        'onDownloadRequested',
        'onDownloadProgress',
        'onDownloadFinished',
        'onContextMenuRequested',
        'onTargetUrlChanged',
        'onContextMenuDismissed',
        'onNavigationUpdate',
        'onActivateView',
        'onPaneFocus',
        'onOpenLinkInOrcaTab',
        'cancelDownload',
        'copyServerDownload',
        'cancelServerDownloadCopy',
        'setGrabMode',
        'awaitGrabSelection',
        'cancelGrab',
        'setGrabLabelAvoidArea',
        'grabPickedElementPresent',
        'captureSelectionScreenshot',
        'extractHoverPayload',
        'navigateGrabSelection',
        'captureCleanPage',
        'onGrabModeToggle',
        'onGrabPolicyRetired',
        'onGrabActionShortcut',
        'onGuestEscape',
        'sessionListProfiles',
        'onSessionProfilesChanged',
        'prepareSshWorkspacePartition',
        'sessionCreateProfile',
        'sessionDeleteProfile',
        'sessionImportCookies',
        'sessionImportCookiesForClientHost',
        'sessionResolvePartition',
        'sessionDetectBrowsers',
        'sessionDetectBrowsersForClientHost',
        'sessionImportFromBrowserForClientHost',
        'sessionClientRouteImportSources',
        'sessionImportFromBrowser',
        'sessionGoogleCookieClearTarget',
        'sessionClearGoogleCookies',
        'sessionClearCookies',
        'sessionClearCookiesForClientHost',
        'sessionClearCookiesForSshHost',
        'sitePermissionsList',
        'sitePermissionsSet',
        'notifyActiveTabChanged',
        'extensionsList',
        'extensionsSetEnabled',
        'extensionsRemove',
        'extensionsLoadUnpacked',
        'extensionsReload',
        'extensionsOpenOptions',
        'extensionsReviewUpdate',
        'onExtensionsChanged',
        'extensionsToolbarState',
        'extensionsSetPinned',
        'extensionsActivateAction',
        'extensionsPageIcon',
        'onExtensionsToolbarChanged',
        'onExtensionsPopupRequested',
        'onRequestTabActivate',
        'replyTabActivate',
        'extensionsInstallFromWebStore',
        'onExtensionInstallPrompt',
        'onExtensionInstallPromptClosed',
        'respondExtensionInstallPrompt',
        'extensionsContextMenuClick',
        'extensionsActionContextMenu'
      ],
      load: () => import('./preload-api/browser/web-browser-api').then((m) => m.createBrowserApi())
    }),
    emulator: createLazyPreloadNamespace({
      keys: [
        'onPaneFocus',
        'onAutoAttach',
        'startFrameStream',
        'stopFrameStream',
        'startVideoStream',
        'stopVideoStream',
        'onFrameStreamFrame',
        'onFrameStreamError'
      ],
      load: () => import('./preload-api/browser/web-browser-api').then((m) => m.createEmulatorApi())
    }),
    gh: createLazyPreloadNamespace({
      keys: [
        'viewer',
        'repoSlug',
        'repoUpstream',
        'prForBranch',
        'refreshPRNow',
        'enqueuePRRefresh',
        'reportVisiblePRRefreshCandidates',
        'onPRRefreshEvent',
        'issue',
        'workItem',
        'workItemByOwnerRepo',
        'workItemDetails',
        'notifyWorkItemMutated',
        'prFileContents',
        'listIssues',
        'createIssue',
        'countWorkItems',
        'listWorkItems',
        'prChecks',
        'prCheckDetails',
        'rerunPRChecks',
        'prComments',
        'setPRCommentReaction',
        'resolveReviewThread',
        'setPRFileViewed',
        'updatePRTitle',
        'mergePR',
        'markPRReadyForReview',
        'setPRAutoMerge',
        'updatePRState',
        'requestPRReviewers',
        'removePRReviewers',
        'updateIssue',
        'addIssueComment',
        'addPRReviewCommentReply',
        'addPRReviewComment',
        'listLabels',
        'listAssignableUsers',
        'onWorkItemMutated',
        'checkOrcaStarred',
        'starOrca',
        'rateLimit',
        'listBindableAccounts',
        'validateAccountBinding',
        'diagnoseAuth',
        'listAccessibleProjects',
        'resolveProjectRef',
        'listProjectViews',
        'getProjectViewTable',
        'projectWorkItemDetailsBySlug',
        'updateProjectItemField',
        'clearProjectItemField',
        'updateIssueBySlug',
        'updatePullRequestBySlug',
        'addIssueCommentBySlug',
        'updateIssueCommentBySlug',
        'deleteIssueCommentBySlug',
        'listLabelsBySlug',
        'listAssignableUsersBySlug',
        'listIssueTypesBySlug',
        'updateIssueTypeBySlug'
      ],
      load: () => import('./preload-api/github/web-github-api').then((m) => m.createGitHubApi())
    }),
    gl: createLazyPreloadNamespace({
      keys: [
        'viewer',
        'diagnoseAuth',
        'rateLimit',
        'projectSlug',
        'mrForBranch',
        'mr',
        'listMRs',
        'listWorkItems',
        'issue',
        'listIssues',
        'createIssue',
        'updateIssue',
        'addIssueComment',
        'listLabels',
        'listAssignableUsers',
        'todos',
        'workItemDetails',
        'closeMR',
        'reopenMR',
        'mergeMR',
        'updateMR',
        'updateMRReviewers',
        'addMRComment',
        'addMRInlineComment',
        'resolveMRDiscussion',
        'jobTrace',
        'retryJob',
        'workItemByPath'
      ],
      load: () => import('./preload-api/gitlab/web-gitlab-api').then((m) => m.createGitLabApi())
    }),
    hostedReview: createRuntimeNamespaceApi('hostedReview'),
    linear: createRuntimeNamespaceApi('linear'),
    jira: createLazyPreloadNamespace({
      keys: [
        'connect',
        'disconnect',
        'selectSite',
        'status',
        'readStatus',
        'testConnection',
        'searchIssues',
        'cancelSearchIssues',
        'listIssues',
        'getIssue',
        'lookupIssueSummary',
        'cancelIssueSummary',
        'createIssue',
        'generateIssueSummary',
        'cancelGenerateIssueSummary',
        'updateIssue',
        'addIssueComment',
        'issueComments',
        'listProjects',
        'listFavouriteFilters',
        'listIssueTypes',
        'listCreateFields',
        'listPriorities',
        'listAssignableUsers',
        'listAssignableUsersForProject',
        'searchUsers',
        'listTransitions',
        'getProjectStatusOrder'
      ],
      load: () => import('./preload-api/jira/web-jira-api').then((m) => m.createWebJiraApi())
    }),
    hooks: createLazyPreloadNamespace({
      keys: ['check', 'inspectSetupScriptImports', 'readIssueCommand', 'writeIssueCommand'],
      load: () => import('./preload-api/web-review-api').then((m) => m.createHooksApi())
    }),
    stats: {
      getSummary: async () =>
        callRuntimeResult<StatsSummary>('stats.summary').catch(() => ({
          totalAgentsSpawned: 0,
          totalPRsCreated: 0,
          totalAgentTimeMs: 0,
          firstEventAt: null
        }))
    },
    memory: {
      getSnapshot: () => Promise.resolve(null),
      // The web client reads no local host, so it has nothing to warn about.
      readPerfNoticeSignals: () => Promise.resolve(null),
      countHiddenBrowserPages: () => Promise.resolve(0),
      // Browser pages have no native-window veto; document visibility owns admission.
      resourceWindowVisible: () => Promise.resolve(true),
      onResourceWindowVisibility: () => () => {}
    },
    aiVault: createLazyPreloadNamespace({
      keys: [
        'searchSessions',
        'searchStatus',
        'setSearchEnabled',
        'clearSearchIndex',
        'listSessions',
        'resolveSessionTitles',
        'cancelListSessions',
        'prepareSessionResume',
        'prepareSessionHandoff',
        'listSubagentSessions',
        'getFirstUserPrompt',
        'deleteSession',
        'onWindowFocused',
        'getScanProgress',
        'onScanProgress'
      ],
      load: () =>
        import('./preload-api/agents/web-ai-vault-api').then((m) => m.createWebAiVaultApi())
    }),
    aiMemory: createLazyPreloadNamespace({
      keys: [
        'getBootstrapSnapshot',
        'updateConfig',
        'getStatus',
        'listProjects',
        'createProject',
        'linkRepo',
        'unlinkRepo',
        'listPages',
        'readPage',
        'writePage',
        'deletePage',
        'search',
        'exportMemory',
        'importMemory',
        'runMaintenance',
        'runSetup',
        'pickPath'
      ],
      load: () =>
        import('./preload-api/agents/web-ai-memory-api').then((m) => m.createWebAiMemoryApi())
    }),
    claudeUsage: createLazyPreloadNamespace({
      keys: USAGE_PROVIDER_KEYS,
      load: () =>
        import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
          m.createRuntimeUsageProviderApi(callRuntimeResult, 'claudeUsage')
        )
    }),
    codexUsage: createLazyPreloadNamespace({
      keys: USAGE_PROVIDER_KEYS,
      load: () =>
        import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
          m.createRuntimeUsageProviderApi(callRuntimeResult, 'codexUsage')
        )
    }),
    openCodeUsage: createLazyPreloadNamespace({
      keys: USAGE_PROVIDER_KEYS,
      load: () =>
        import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
          m.createRuntimeUsageProviderApi(callRuntimeResult, 'openCodeUsage')
        )
    }),
    museUsage: createLazyPreloadNamespace({
      keys: USAGE_PROVIDER_KEYS,
      load: () =>
        import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
          m.createRuntimeUsageProviderApi(callRuntimeResult, 'museUsage')
        )
    }),
    preflight: createLazyPreloadNamespace({
      keys: [
        'check',
        'zcodeInteractiveCapability',
        'detectAgents',
        'refreshAgents',
        'detectRemoteAgents',
        'detectRemoteWindowsTerminalCapabilities'
      ],
      load: () =>
        import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
          m.createPreflightApi()
        )
    }),
    notifications: createLazyPreloadNamespace({
      keys: [
        'getDesktopAwayState',
        'dispatch',
        'acknowledgeAttention',
        'dismiss',
        'settleStructuredPrompts',
        'openSystemSettings',
        'getPermissionStatus',
        'probeDelivery',
        'playSound',
        'onPlayRequested'
      ],
      load: () =>
        import('./preload-api/app/web-notifications-api').then((m) => m.createNotificationsApi())
    }),
    // Eager: the Status Bar reads and subscribes to rateLimits on initial boot.
    rateLimits: createRateLimitsApi(),
    opencodeGoCredentials: createLazyPreloadNamespace({
      keys: ['getStatus', 'saveApiKey', 'clearApiKey'],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createOpenCodeGoCredentialsApi()
        )
    }),
    minimaxCredentials: createLazyPreloadNamespace({
      keys: ['getStatus', 'saveCookie', 'clearCookie', 'saveApiKey', 'clearApiKey'],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createMiniMaxCredentialsApi()
        )
    }),
    zcodePlanCredentials: createLazyPreloadNamespace({
      keys: ['getStatus', 'saveApiKey', 'clearApiKey'],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createZcodePlanCredentialsApi()
        )
    }),
    deepseekCredentials: createLazyPreloadNamespace({
      keys: ['getStatus', 'saveApiKey', 'clearApiKey'],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createDeepSeekCredentialsApi()
        )
    }),
    grokAccounts: createLazyPreloadNamespace({
      keys: ['getStatus'],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) => m.createGrokAccountsApi())
    }),
    cursorAccounts: createLazyPreloadNamespace({
      keys: ['getStatus'],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createCursorAccountsApi()
        )
    }),
    copilotAccounts: createLazyPreloadNamespace({
      keys: ['getStatus'],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createCopilotAccountsApi()
        )
    }),
    codexAccounts: createLazyPreloadNamespace({
      keys: [
        'list',
        'add',
        'cancelPendingLogin',
        'getPendingLoginUrl',
        'onPendingLoginUrlChanged',
        'reauthenticate',
        'remove',
        'rename',
        'select',
        'listStalePanes',
        'listRecordedPaneLanes',
        'forgetStalePanes'
      ],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createCodexAccountsApi()
        )
    }),
    claudeAccounts: createLazyPreloadNamespace({
      keys: [
        'list',
        'add',
        'cancelPendingLogin',
        'reauthenticate',
        'waitForSignInLink',
        'remove',
        'rename',
        'select'
      ],
      load: () =>
        import('./preload-api/agents/web-agent-accounts-api').then((m) =>
          m.createClaudeAccountsApi()
        )
    }),
    cli: createLazyPreloadNamespace({
      keys: [
        'getInstallStatus',
        'install',
        'remove',
        'getWslInstallStatus',
        'installWsl',
        'removeWsl'
      ],
      load: () =>
        import('./preload-api/host-capabilities/web-cli-api').then((m) => m.createCliApi())
    }),
    macosTccPrompts: createLazyPreloadNamespace({
      keys: ['onThreshold', 'consumePending', 'acknowledgePending', 'releasePending', 'dismiss'],
      load: () =>
        import('./preload-api/host-capabilities/web-macos-tcc-api').then((m) =>
          m.createMacosTccPromptsApi()
        )
    }),
    codexConfigSync: {
      status: () =>
        Promise.resolve({ state: 'synced', reason: null, systemConfigPath: '' } as const)
    },
    developerPermissions: createLazyPreloadNamespace({
      keys: ['getStatus', 'request', 'openSettings', 'testLocalNetworkConnection'],
      load: () =>
        import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
          m.createDeveloperPermissionsApi()
        )
    }),
    computerUsePermissions: createLazyPreloadNamespace({
      keys: ['getStatus', 'openSetup', 'reset'],
      load: () =>
        import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
          m.createComputerUsePermissionsApi()
        )
    }),
    updater: createLazyPreloadNamespace({
      keys: [
        'getVersion',
        'getStatus',
        'check',
        'download',
        'quitAndInstall',
        'dismissNudge',
        'dismissAvailableUpdate',
        'snoozeRequiredUpdate',
        'getLinuxPackageInstallInstructions',
        'showLinuxPackage',
        'listBuilds',
        'onStatus',
        'onClearDismissal'
      ],
      load: () => import('./preload-api/app/web-updater-api').then((m) => m.createUpdaterApi())
    }),
    shell: createLazyPreloadNamespace({
      keys: [
        'openPath',
        'openInFileManager',
        'openInExternalEditor',
        'openUrl',
        'openFilePath',
        'openFileUri',
        'pathExists',
        'pathsExist',
        'pickAttachment',
        'pickAttachments',
        'pickImage',
        'pickRepoIconImage',
        'pickAudio',
        'pickDirectory'
      ],
      load: () => import('./preload-api/browser/web-shell-api').then((m) => m.createShellApi())
    }),
    skills: createLazyPreloadNamespace({
      keys: [
        'discover',
        'bundledPlan',
        'bundledExecute',
        'bundledAutoUpdate',
        'prepareShare',
        'publishShare',
        'cancelShare',
        'releaseShare',
        'resolveShare',
        'installShare',
        'installBundleShare',
        'installPackageVersion',
        'installBundlePackageVersion',
        'cancelInstall',
        'previewInstall',
        'previewBundleInstall',
        'removeInstall',
        'deleteSupported',
        'previewDelete',
        'delete',
        'listManagedInstalls',
        'getPackage',
        'listOwnedShares',
        'revokeShare',
        'deletePackage',
        'listWslDistros',
        'onInstallProgress',
        'onShareProgress'
      ],
      load: () =>
        import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
          m.createSkillsApi()
        )
    }),
    pty: createPtyApi(),
    ssh: createSshApi(),
    wsl: {
      isAvailable: () => callRuntimeResult<boolean>('host.wsl.isAvailable').catch(() => false),
      listDistros: () => callRuntimeResult<string[]>('host.wsl.listDistros').catch(() => []),
      // A web client picks no local Windows folders.
      resolveMappedDrivePath: () => Promise.resolve(null)
    },
    // Desktop-only: a web client never owns a WSL move's desktop stores.
    wslMove: {
      listPendingRendererRewrites: () => Promise.resolve([]),
      recordStoreRewritten: () => Promise.resolve({ recorded: false, reason: 'gated-off' }),
      preview: () => Promise.resolve({ outcome: 'refused', code: 'wsl_move_unavailable' }),
      start: () => Promise.resolve({ outcome: 'refused', code: 'wsl_move_unavailable' }),
      cancel: () => Promise.resolve(false),
      listUnfinished: () => Promise.resolve([]),
      isRunning: () => Promise.resolve(false),
      useProjectHereAgain: () => Promise.resolve({ released: false, reason: 'gated-off' }),
      onProgress: () => () => {},
      listOrchestrator: () => Promise.resolve([]),
      orchestratorUserAction: () => Promise.resolve(null),
      orchestratorProjectOpened: () => Promise.resolve(),
      onOrchestratorStatus: () => () => {},
      onOrchestratorSleptPanesRequest: () => () => {},
      answerOrchestratorSleptPanes: () => Promise.resolve()
    },
    // Desktop-only: a web client never converts this computer's projects.
    wslDriveUnc: {
      convert: () => Promise.resolve({ outcome: 'refused', blockers: [] }),
      listPendingRendererRewrites: () => Promise.resolve([]),
      recordStoreRewritten: () => Promise.resolve({ recorded: false, reason: 'gated-off' })
    },
    pwsh: {
      isAvailable: () => callRuntimeResult<boolean>('host.pwsh.isAvailable').catch(() => false)
    },
    gitBash: {
      isAvailable: () => callRuntimeResult<boolean>('host.gitBash.isAvailable').catch(() => false)
    },
    ...createWebAgentStatusApi(),
    ...createWebMobileApi(),
    ...createWebTelemetryApi()
  }
}
