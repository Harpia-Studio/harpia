import type { StateCreator } from 'zustand'
import type { AppState } from './types'
import { createLazyLinearIssueRead, createLazyZustandSlice } from './lazy-slice'
import type { JiraSlice } from './slices/jira/jira-slice-contract'
import type { LinearSlice } from './slices/linear/linear-slice-contract'
import type { GitHubSlice } from './github/github-slice-contract'
import type { WorkspaceCleanupSlice } from './slices/workspace-cleanup/create-workspace-cleanup-slice'
import type { HostedReviewSlice } from './slices/hosted-review/hosted-review'
import type { DiffCommentsSlice } from './slices/diff-comments/create-diff-comments-slice'
import type { RemoteServerUpdatesSlice } from './slices/runtime-host-updates/remote-server-updates'
import type { AgentCliUpdatesSlice } from './slices/runtime-host-updates/agent-cli-updates'
import type { PullRequestGenerationSlice } from './slices/hosted-review/generation/pull-request-generation-state'
import type { CommitMessageGenerationSlice } from './slices/hosted-review/generation/commit-message-generation'
import type {
  ClaudeUsageSlice,
  CodexUsageSlice,
  MuseUsageSlice,
  OpenCodeUsageSlice
} from './slices/usage/usage-provider-slice-contract'
import type { RateLimitSlice } from './slices/usage/rate-limits'
import type { EphemeralVmLifecycleSlice } from './slices/ephemeral-vm/ephemeral-vm-lifecycle'
import type { DictationSlice } from './slices/dictation/dictation'
import { createEmptyRateLimitState } from '../../../shared/agent-usage/rate-limits/rate-limit-state-factory'

export const createLazyJiraSlice = createLazyZustandSlice<JiraSlice>({
  initialState: {
    jiraStatus: { connected: false, viewer: null },
    jiraStatusChecked: false,
    jiraStatusContextKey: null,
    jiraConnectionRevisions: {},
    jiraIssueCache: {},
    jiraIssueSummaryCache: {},
    jiraSearchCache: {}
  },
  load: () => import('./slices/jira/jira').then((m) => m.createJiraSlice),
  asyncActions: [
    'checkJiraConnection',
    'readJiraStatus',
    'lookupJiraIssueSummary',
    'connectJira',
    'testJiraConnection',
    'selectJiraSite',
    'disconnectJira',
    'fetchJiraIssue',
    'searchJiraIssues',
    'listJiraIssues'
  ],
  syncVoidActions: ['patchJiraIssue']
})

export const createLazyLinearSlice = createLazyZustandSlice<LinearSlice>({
  initialState: {
    linearStatus: { connected: false, viewer: null },
    linearStatusObserved: false,
    linearStatusChecked: false,
    linearStatusContextKey: null,
    linearIssueCache: {},
    linearSearchCache: {},
    linearListCache: {},
    linearTeamCache: {},
    linearProjectCache: {},
    linearProjectDetailCache: {},
    linearProjectIssueCache: {},
    linearCustomViewCache: {},
    linearCustomViewDetailCache: {},
    linearCustomViewIssueCache: {},
    linearCustomViewProjectCache: {}
  },
  load: () => import('./slices/linear/linear').then((m) => m.createLinearSlice),
  asyncActions: [
    'checkLinearConnection',
    'connectLinear',
    'testLinearConnection',
    'selectLinearWorkspace',
    'disconnectLinear',
    'disconnectLinearWorkspace',
    'listLinearTeams',
    'listLinearProjects',
    'fetchLinearProject',
    'listLinearCustomViews',
    'fetchLinearCustomView',
    'listLinearCustomViewProjects'
  ],
  syncVoidActions: ['prefetchLinearIssues', 'invalidateLinearIssueLists', 'patchLinearIssue'],
  syncOverrides: (_set, _get, _store, ensureLoaded) => ({
    getCachedLinearIssues: () => null,
    getCachedLinearTeams: () => null,
    getCachedLinearProjects: () => null,
    getCachedLinearCustomViews: () => null,
    fetchLinearIssue: (...args) =>
      createLazyLinearIssueRead(() => ensureLoaded().then((s) => s.fetchLinearIssue(...args))),
    refreshLinearIssue: (...args) =>
      createLazyLinearIssueRead(() => ensureLoaded().then((s) => s.refreshLinearIssue(...args))),
    searchLinearIssues: (...args) =>
      createLazyLinearIssueRead(() => ensureLoaded().then((s) => s.searchLinearIssues(...args))),
    listLinearIssues: (...args) =>
      createLazyLinearIssueRead(() => ensureLoaded().then((s) => s.listLinearIssues(...args))),
    listLinearProjectIssues: (...args) =>
      createLazyLinearIssueRead(() =>
        ensureLoaded().then((s) => s.listLinearProjectIssues(...args))
      ),
    listLinearCustomViewIssues: (...args) =>
      createLazyLinearIssueRead(() =>
        ensureLoaded().then((s) => s.listLinearCustomViewIssues(...args))
      )
  })
})

function createStubGitHubSourceCollections() {
  return {
    capture: () => null,
    owns: () => false,
    adopt: <T,>(repo: T) => repo,
    catalogSnapshot: () => undefined,
    sync: () => {},
    syncHostRepos: () => {},
    applyCatalogSnapshot: () => {}
  } as unknown as GitHubSlice['githubSourceCollections']
}

function createStubGitHubTaskCache() {
  return new Proxy(
    {},
    {
      has: (_target, prop) => typeof prop === 'string',
      get: (_target, prop) => {
        if (typeof prop === 'symbol') return undefined
        return () => undefined
      }
    }
  ) as unknown as GitHubSlice['githubTaskCache']
}

export const createLazyGitHubSlice = createLazyZustandSlice<GitHubSlice>({
  initialState: {
    githubSourceCollections: createStubGitHubSourceCollections(),
    githubTaskCache: createStubGitHubTaskCache(),
    prCache: {},
    issueCache: {},
    checksCache: {},
    commentsCache: {},
    reviewThreadResolutionsInFlight: {},
    prRefreshSequences: {},
    prRefreshStates: {},
    prVisibleRefreshGeneration: 0,
    visibleReviewWorktreeIds: [],
    visibleReviewCardWorktreeIds: [],
    visibleItemPageReviewWorktreeIds: [],
    workItemsCache: {},
    workItemsInvalidationNonce: 0,
    projectViewCache: {}
  },
  load: () => import('./github/github').then((m) => m.createGitHubSlice),
  mergeNonFunctionKeys: ['githubSourceCollections', 'githubTaskCache'],
  asyncActions: [
    'fetchPRForBranch',
    'fetchIssue',
    'fetchPRChecks',
    'fetchPRCheckDetails',
    'fetchPRComments',
    'readPRComments',
    'addPRConversationComment',
    'addPRReviewCommentReply',
    'setPRCommentReaction',
    'resolveReviewThread',
    'initGitHubCache',
    'reportVisibleGitHubPRRefreshCandidates',
    'fetchWorkItems',
    'fetchWorkItemsAcrossRepos',
    'fetchWorkItemsNextPage',
    'countWorkItemsAcrossRepos',
    'setIssueSourcePreference',
    'fetchProjectViewTable',
    'updateProjectFieldValue',
    'clearProjectFieldValue',
    'patchProjectIssueOrPr',
    'patchProjectRowIssueType'
  ],
  syncVoidActions: [
    'refreshAllGitHub',
    'refreshGitHubForWorktree',
    'refreshGitHubForWorktreeIfStale',
    'enqueueGitHubPRRefresh',
    'bumpGitHubPRVisibleRefreshGeneration',
    'applyGitHubPRRefreshEvent',
    'expireGitHubPRRefreshState',
    'prefetchWorkItems',
    'patchWorkItem',
    'evictGitHubRepoCaches',
    'patchProjectRowContent'
  ],
  syncOverrides: (set) => ({
    setVisibleReviewCardWorktreeIds: (ids) => set({ visibleReviewCardWorktreeIds: ids }),
    setVisibleItemPageReviewWorktreeIds: (ids) => set({ visibleItemPageReviewWorktreeIds: ids }),
    getEffectiveGitHubPRRefreshState: () => undefined,
    getCachedWorkItems: () => null,
    getWorkItemsSourcesAndError: () => ({ sources: null, error: null }),
    getWorkItemsAnySourcesForRepo: () => null
  })
})

export const createLazyWorkspaceCleanupSlice = createLazyZustandSlice<WorkspaceCleanupSlice>({
  initialState: {
    workspaceCleanupScan: null,
    workspaceCleanupProgress: null,
    workspaceCleanupLoading: false,
    workspaceCleanupError: null,
    workspaceCleanupDismissals: {},
    workspaceCleanupViewedCandidates: {}
  },
  load: () =>
    import('./slices/workspace-cleanup/create-workspace-cleanup-slice').then(
      (m) => m.createWorkspaceCleanupSlice
    ),
  asyncActions: [
    'scanWorkspaceCleanup',
    'hydrateWorkspaceCleanupFromCache',
    'dismissWorkspaceCleanupCandidates',
    'restoreWorkspaceCleanupCandidates',
    'resetWorkspaceCleanupDismissals',
    'removeWorkspaceCleanupCandidates'
  ],
  syncVoidActions: ['markWorkspaceCleanupCandidateViewed'],
  syncOverrides: () => ({
    beginUnverifiedRemovalConsent: () => null
  })
})

export const createLazyHostedReviewSlice = createLazyZustandSlice<HostedReviewSlice>({
  initialState: {
    hostedReviewCache: {}
  },
  load: () => import('./slices/hosted-review/hosted-review').then((m) => m.createHostedReviewSlice),
  asyncActions: [
    'getHostedReviewCreationEligibility',
    'createHostedReview',
    'createStackedHostedReview',
    'fetchHostedReviewForBranch'
  ]
})

export const createLazyDiffCommentsSlice = createLazyZustandSlice<DiffCommentsSlice>({
  initialState: {},
  load: () =>
    import('./slices/diff-comments/create-diff-comments-slice').then(
      (m) => m.createDiffCommentsSlice
    ),
  asyncActions: [
    'addDiffComment',
    'updateDiffComment',
    'clearDeliveredDiffComments',
    'markDiffCommentsSent',
    'deleteDiffComment',
    'deleteDiffCommentsByIds'
  ],
  syncOverrides: (_set, get) => ({
    getDiffComments: (worktreeId) => {
      if (!worktreeId) return []
      const byRepo = get().worktreesByRepo
      for (const worktrees of Object.values(byRepo)) {
        const match = worktrees.find((w) => w.id === worktreeId)
        if (match) return match.diffComments ?? []
      }
      return []
    }
  })
})

export const createLazyRemoteServerUpdatesSlice = createLazyZustandSlice<RemoteServerUpdatesSlice>({
  initialState: {
    remoteServerUpdates: new Map(),
    remoteServerUpdateCheckOptions: null,
    remoteServerUpdatesCheckRevision: 0,
    remoteServerUpdatesChecking: false,
    remoteServerUpdatesRunning: false,
    remoteServerUpdateDialogOpen: false,
    remoteServerUpdateDialogOpeningId: 0,
    remoteServerUpdatesLastCheckedAt: null
  },
  load: () =>
    import('./slices/runtime-host-updates/remote-server-updates').then(
      (m) => m.createRemoteServerUpdatesSlice
    ),
  asyncActions: ['refreshRemoteServerUpdates', 'startRemoteServerUpdates'],
  syncOverrides: (set) => ({
    setRemoteServerUpdateDialogOpen: (open) =>
      set((s) => ({
        remoteServerUpdateDialogOpen: open,
        remoteServerUpdateDialogOpeningId: s.remoteServerUpdateDialogOpeningId + 1
      }))
  })
})

export const createLazyAgentCliUpdatesSlice = createLazyZustandSlice<AgentCliUpdatesSlice>({
  initialState: {
    agentCliUpdates: new Map()
  },
  load: () =>
    import('./slices/runtime-host-updates/agent-cli-updates').then(
      (m) => m.createAgentCliUpdatesSlice
    ),
  asyncActions: ['checkAgentCliUpdates', 'checkAgentCliUpdatesOnOpen', 'runAgentCliUpdate'],
  syncVoidActions: ['recheckAgentCliUpdates', 'forgetAgentCliUpdateHosts'],
  syncOverrides: (set) => ({
    clearAgentCliUpdates: () => set({ agentCliUpdates: new Map() })
  })
})

export const createLazyPullRequestGenerationSlice =
  createLazyZustandSlice<PullRequestGenerationSlice>({
    initialState: {
      pullRequestGenerationRequestSeq: 0,
      pullRequestGenerationRecords: {}
    },
    load: () =>
      import('./slices/hosted-review/generation/pull-request-generation').then(
        (m) => m.createPullRequestGenerationSlice
      ),
    syncVoidActions: [
      'setPullRequestGenerationRecord',
      'updatePullRequestGenerationRecord',
      'prunePullRequestGenerationRecords'
    ],
    syncOverrides: (set, get) => ({
      allocatePullRequestGenerationRequestId: () => {
        const next = get().pullRequestGenerationRequestSeq + 1
        set({ pullRequestGenerationRequestSeq: next })
        return next
      }
    })
  })

export const createLazyCommitMessageGenerationSlice =
  createLazyZustandSlice<CommitMessageGenerationSlice>({
    initialState: {
      commitMessageGenerationRequestSeq: 0,
      commitMessageGenerationRecords: {}
    },
    load: () =>
      import('./slices/hosted-review/generation/commit-message-generation').then(
        (m) => m.createCommitMessageGenerationSlice
      ),
    syncVoidActions: [
      'setCommitMessageGenerationRecord',
      'updateCommitMessageGenerationRecord',
      'pruneCommitMessageGenerationRecords'
    ],
    syncOverrides: (set, get) => ({
      allocateCommitMessageGenerationRequestId: () => {
        const next = get().commitMessageGenerationRequestSeq + 1
        set({ commitMessageGenerationRequestSeq: next })
        return next
      }
    })
  })

function createLazyUsageSlice<TSlice extends Record<string, unknown>>(
  prefix: 'claude' | 'codex' | 'openCode' | 'muse',
  name: 'Claude' | 'Codex' | 'OpenCode' | 'Muse',
  exportName:
    | 'createClaudeUsageSlice'
    | 'createCodexUsageSlice'
    | 'createOpenCodeUsageSlice'
    | 'createMuseUsageSlice'
): StateCreator<AppState, [], [], TSlice> {
  return createLazyZustandSlice<TSlice>({
    initialState: {
      [`${prefix}UsageFailure`]: null,
      [`${prefix}UsageScope`]: 'orca',
      [`${prefix}UsageRange`]: '30d',
      [`${prefix}UsageScanState`]: null,
      [`${prefix}UsageSummary`]: null,
      [`${prefix}UsageDaily`]: [],
      [`${prefix}UsageModelBreakdown`]: [],
      [`${prefix}UsageProjectBreakdown`]: [],
      [`${prefix}UsageRecentSessions`]: []
    } as Partial<TSlice>,
    load: () =>
      import('./slices/usage/usage-provider-slices').then(
        (m) => m[exportName] as unknown as StateCreator<AppState, [], [], TSlice>
      ),
    asyncActions: [
      `set${name}UsageEnabled`,
      `set${name}UsageScope`,
      `set${name}UsageRange`,
      `fetch${name}Usage`,
      `enable${name}Usage`,
      `refresh${name}Usage`
    ] as (keyof TSlice)[],
    subscribeActions: [`observe${name}Usage`] as (keyof TSlice)[]
  })
}

export const createLazyClaudeUsageSlice = createLazyUsageSlice<ClaudeUsageSlice>(
  'claude',
  'Claude',
  'createClaudeUsageSlice'
)
export const createLazyCodexUsageSlice = createLazyUsageSlice<CodexUsageSlice>(
  'codex',
  'Codex',
  'createCodexUsageSlice'
)
export const createLazyOpenCodeUsageSlice = createLazyUsageSlice<OpenCodeUsageSlice>(
  'openCode',
  'OpenCode',
  'createOpenCodeUsageSlice'
)
export const createLazyMuseUsageSlice = createLazyUsageSlice<MuseUsageSlice>(
  'muse',
  'Muse',
  'createMuseUsageSlice'
)

export const createLazyRateLimitSlice = createLazyZustandSlice<RateLimitSlice>({
  initialState: {
    rateLimits: createEmptyRateLimitState()
  },
  load: () => import('./slices/usage/rate-limits').then((m) => m.createRateLimitSlice),
  asyncActions: [
    'fetchRateLimits',
    'refreshRateLimits',
    'refreshProviderUsage',
    'refreshGrokRateLimits',
    'refreshCursorRateLimits',
    'refreshCopilotRateLimits',
    'refreshOpenCodeGoRateLimits',
    'refreshZcodeRateLimits',
    'refreshDeepSeekRateLimits',
    'refreshClaudeRateLimitsForTarget',
    'refreshCodexRateLimitsForTarget',
    'consumeCodexRateLimitResetCredit',
    'redeemClaudeResetGrant',
    'fetchInactiveClaudeAccountUsage',
    'fetchInactiveCodexAccountUsage'
  ],
  syncOverrides: (set) => ({
    setRateLimitsFromPush: (rateLimits) => {
      if (
        rateLimits &&
        typeof rateLimits === 'object' &&
        'claude' in rateLimits &&
        'codex' in rateLimits &&
        'antigravity' in rateLimits
      ) {
        set({ rateLimits })
      }
    }
  })
})

export const createLazyEphemeralVmLifecycleSlice =
  createLazyZustandSlice<EphemeralVmLifecycleSlice>({
    initialState: {
      ephemeralVmRuntimesByWorkspaceId: {},
      wakingEphemeralVmWorkspaceIds: {}
    },
    load: () =>
      import('./slices/ephemeral-vm/ephemeral-vm-lifecycle').then(
        (m) => m.createEphemeralVmLifecycleSlice
      ),
    asyncActions: ['refreshEphemeralVmRuntimes'],
    syncVoidActions: ['setEphemeralVmWorkspaceWaking']
  })

export const createLazyDictationSlice = createLazyZustandSlice<DictationSlice>({
  initialState: {
    dictationState: 'idle',
    liveText: { committed: '', tentative: '', speechPending: false },
    activeModelId: null,
    modelStates: []
  },
  load: () => import('./slices/dictation/dictation').then((m) => m.createDictationSlice),
  asyncActions: ['refreshModelStates'],
  syncOverrides: (set) => ({
    setDictationState: (dictationState) => set({ dictationState }),
    setLiveText: (liveText) => set({ liveText }),
    setActiveModelId: (activeModelId) => set({ activeModelId }),
    setModelStates: (modelStates) => set({ modelStates })
  })
})
