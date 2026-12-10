import type { PreloadApi } from '../../../preload/api-types'
import type { StatsSummary } from '../../../shared/diagnostics/process-stats-types'
import { createLazyPreloadNamespace } from './preload-api/lazy-preload-namespace'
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

export function installWebPreloadApi(): void {
  webRuntimeState.activeEnvironment = readStoredWebRuntimeEnvironment()
  const webWindow = window as unknown as { __ORCA_WEB_CLIENT__?: boolean }
  webWindow.__ORCA_WEB_CLIENT__ = true
  window.api = withFallback(createWebPreloadApi(), []) as PreloadApi
}

function createWebPreloadApi(): Omit<Partial<PreloadApi>, 'settings' | 'plugins' | 'speech'> & {
  settings: Partial<PreloadApi['settings']>
  plugins: Partial<PreloadApi['plugins']>
  speech: Partial<PreloadApi['speech']>
} {
  return {
    ...createWebAppApi(),
    ...createWebStarNagApi(),
    ...createWebPlatformApi(),
    ...createWebWorkspacePortsApi(),
    linkPreview: createLazyPreloadNamespace(() =>
      import('./preload-api/browser/web-link-preview-api').then((m) => m.createWebLinkPreviewApi())
    ),
    ...createWebOrcaProfilesApi(),
    ...createWebE2EApi(),
    ...createWebSettingsApi(),
    keybindings: createWebKeybindingsApi(),
    ui: createWebUiApi(),
    plugins: createLazyPreloadNamespace(() =>
      import('./preload-api/host-capabilities/web-plugins-api').then((m) => m.createWebPluginsApi())
    ),
    ...createWebDiagnosticsApi(),
    ...createWebWorkspaceSessionApi(),
    ...createWebOnboardingApi(),
    ...createWebGithubCacheApi(),
    runtime: createWebRuntimeApi(),
    nativeChat: createWebNativeChatApi(),
    speech: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-speech-api').then((m) => m.createWebSpeechApi())
    ),
    runtimeEnvironments: createRuntimeEnvironmentsApi(),
    repos: createReposApi(),
    worktrees: createWorktreesApi(),
    workspaceCleanup: createLazyPreloadNamespace(() =>
      import('./preload-api/workspaces/web-workspace-cleanup-api').then((m) =>
        m.createWorkspaceCleanupApi()
      )
    ),
    fs: createLazyPreloadNamespace(() =>
      import('./preload-api/filesystem/web-filesystem-api').then((m) => m.createFileApi())
    ),
    git: createLazyPreloadNamespace(() =>
      import('./preload-api/git/web-git-api').then((m) => m.createGitApi())
    ),
    browser: createLazyPreloadNamespace(() =>
      import('./preload-api/browser/web-browser-api').then((m) => m.createBrowserApi())
    ),
    emulator: createLazyPreloadNamespace(() =>
      import('./preload-api/browser/web-browser-api').then((m) => m.createEmulatorApi())
    ),
    gh: createLazyPreloadNamespace(() =>
      import('./preload-api/github/web-github-api').then((m) => m.createGitHubApi())
    ),
    gl: createLazyPreloadNamespace(() =>
      import('./preload-api/gitlab/web-gitlab-api').then((m) => m.createGitLabApi())
    ),
    hostedReview: createRuntimeNamespaceApi('hostedReview'),
    linear: createRuntimeNamespaceApi('linear'),
    jira: createLazyPreloadNamespace(() =>
      import('./preload-api/jira/web-jira-api').then((m) => m.createWebJiraApi())
    ),
    hooks: createLazyPreloadNamespace(() =>
      import('./preload-api/web-review-api').then((m) => m.createHooksApi())
    ),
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
    aiVault: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-ai-vault-api').then((m) => m.createWebAiVaultApi())
    ),
    aiMemory: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-ai-memory-api').then((m) => m.createWebAiMemoryApi())
    ),
    claudeUsage: createLazyPreloadNamespace(() =>
      import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
        m.createRuntimeUsageProviderApi(callRuntimeResult, 'claudeUsage')
      )
    ),
    codexUsage: createLazyPreloadNamespace(() =>
      import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
        m.createRuntimeUsageProviderApi(callRuntimeResult, 'codexUsage')
      )
    ),
    openCodeUsage: createLazyPreloadNamespace(() =>
      import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
        m.createRuntimeUsageProviderApi(callRuntimeResult, 'openCodeUsage')
      )
    ),
    museUsage: createLazyPreloadNamespace(() =>
      import('../runtime/usage-analytics/runtime-usage-provider-api').then((m) =>
        m.createRuntimeUsageProviderApi(callRuntimeResult, 'museUsage')
      )
    ),
    preflight: createLazyPreloadNamespace(() =>
      import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
        m.createPreflightApi()
      )
    ),
    notifications: createLazyPreloadNamespace(() =>
      import('./preload-api/app/web-notifications-api').then((m) => m.createNotificationsApi())
    ),
    rateLimits: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-rate-limits-api').then((m) => m.createRateLimitsApi())
    ),
    opencodeGoCredentials: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) =>
        m.createOpenCodeGoCredentialsApi()
      )
    ),
    minimaxCredentials: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) =>
        m.createMiniMaxCredentialsApi()
      )
    ),
    zcodePlanCredentials: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) =>
        m.createZcodePlanCredentialsApi()
      )
    ),
    deepseekCredentials: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) =>
        m.createDeepSeekCredentialsApi()
      )
    ),
    grokAccounts: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) => m.createGrokAccountsApi())
    ),
    cursorAccounts: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) => m.createCursorAccountsApi())
    ),
    copilotAccounts: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) =>
        m.createCopilotAccountsApi()
      )
    ),
    codexAccounts: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) => m.createCodexAccountsApi())
    ),
    claudeAccounts: createLazyPreloadNamespace(() =>
      import('./preload-api/agents/web-agent-accounts-api').then((m) => m.createClaudeAccountsApi())
    ),
    cli: createLazyPreloadNamespace(() =>
      import('./preload-api/host-capabilities/web-cli-api').then((m) => m.createCliApi())
    ),
    macosTccPrompts: createLazyPreloadNamespace(() =>
      import('./preload-api/host-capabilities/web-macos-tcc-api').then((m) =>
        m.createMacosTccPromptsApi()
      )
    ),
    codexConfigSync: {
      status: () =>
        Promise.resolve({ state: 'synced', reason: null, systemConfigPath: '' } as const)
    },
    developerPermissions: createLazyPreloadNamespace(() =>
      import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
        m.createDeveloperPermissionsApi()
      )
    ),
    computerUsePermissions: createLazyPreloadNamespace(() =>
      import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
        m.createComputerUsePermissionsApi()
      )
    ),
    updater: createLazyPreloadNamespace(() =>
      import('./preload-api/app/web-updater-api').then((m) => m.createUpdaterApi())
    ),
    shell: createLazyPreloadNamespace(() =>
      import('./preload-api/browser/web-shell-api').then((m) => m.createShellApi())
    ),
    skills: createLazyPreloadNamespace(() =>
      import('./preload-api/host-capabilities/web-host-capability-api').then((m) =>
        m.createSkillsApi()
      )
    ),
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
