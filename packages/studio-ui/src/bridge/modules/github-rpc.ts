import type { HarpiaTransport, ProjectRecord } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type {
  GhAccountBindingInventory,
  GhAccountBindingValidationResult,
  GhAuthDiagnostic
} from '../../shared/github/accounts/auth-types'
import type { GetRateLimitResult } from '../../shared/github/api/rate-limit-types'
import type {
  GitHubRerunPRChecksResult,
  PRCheckDetail,
  PRCheckRunDetails
} from '../../shared/github/checks/check-types'
import type { GitHubCommentResult, PRComment } from '../../shared/github/comments/comment-types'
import type {
  GetProjectViewTableResult,
  GitHubProjectCommentMutationResult,
  GitHubProjectMutationResult,
  GitHubProjectViewError,
  ListAccessibleProjectsResult,
  ListAssignableUsersBySlugResult,
  ListIssueTypesBySlugResult,
  ListLabelsBySlugResult,
  ListProjectViewsResult,
  ProjectWorkItemDetailsBySlugResult,
  ResolveProjectRefResult
} from '../../shared/github/projects/project-result-types'
import type {
  GitHubAssignableUser,
  GitHubPRFileContents,
  GitHubViewer,
  IssueInfo,
  PRInfo
} from '../../shared/github/pull-requests/pull-request-types'
import { shouldAcceptMergedFallbackPR } from '../../shared/github/pull-requests/refresh/pr-branch-fallback-rule'
import type {
  GitHubPRRefreshCandidate,
  GitHubPRRefreshEnqueueResult,
  GitHubPRRefreshEvent,
  PRSnapshotReply
} from '../../shared/github/pull-requests/refresh/pull-request-refresh-types'
import type { GitHubRepositoryIdentity } from '../../shared/github/repositories/repository-identity'
import type {
  GitHubWorkItem,
  GitHubWorkItemDetails,
  ListWorkItemsResult
} from '../../shared/github/work-items/work-item-types'
import type {
  CreateHostedReviewResult,
  CreateStackedHostedReviewResult,
  HostedReviewCreationEligibility,
  HostedReviewForBranchArgs,
  HostedReviewForBranchReply,
  HostedReviewInfo
} from '../../shared/source-control/hosted-review/hosted-review-contracts'
import type { GitHubCreateIssueResult } from '../../shared/work-items/issue-mutation-types'
import type { HarpiaRuntimeClient } from '../harpia-runtime-client'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = ['gh', 'hostedReview', 'cache'] as const

const RUNTIME_ID = 'harpia-local-runtime'
const GITHUB_CACHE_STORAGE_KEY = 'harpia.desktop.githubCache.v1'
const LEGACY_GITHUB_CACHE_STORAGE_KEY = 'orca.web.githubCache.v1'
const GITHUB_CACHE_SETTINGS_KEY = 'github.cache.v1'

export type GitHubCacheState = {
  pr: Record<string, { data: PRInfo | null; fetchedAt: number }>
  issue: Record<string, { data: IssueInfo | null; fetchedAt: number }>
}

export type DesktopGithubApis = {
  gh: PreloadApi['gh']
  hostedReview: PreloadApi['hostedReview']
  cache: PreloadApi['cache']
}

type WorkItemMutationPayload = {
  repoPath: string
  repoId?: string
  type: 'issue' | 'pr'
  number: number
}

function resolveGithubRustMethod(method: string): string | null {
  switch (method) {
    case 'github.viewer': return 'github.cli.viewer'
    case 'github.diagnoseAuth': return 'github.cli.diagnoseAuth'
    case 'github.rateLimit': return 'github.cli.rateLimit'
    case 'github.repoSlug': return 'github.cli.repoSlug'
    case 'github.repoUpstream': return 'github.cli.repoUpstream'
    case 'github.repoIssueSource': return 'github.cli.repoIssueSource'
    case 'github.prForBranch': return 'github.cli.prForBranch'
    case 'github.listWorkItems': return 'github.cli.listWorkItems'
    case 'github.countWorkItems': return 'github.cli.countWorkItems'
    case 'github.listIssues': return 'github.cli.listIssues'
    case 'github.issue': return 'github.cli.getIssue'
    case 'github.workItem': return 'github.cli.getWorkItem'
    case 'github.workItemByOwnerRepo': return 'github.cli.getWorkItemByOwnerRepo'
    case 'github.workItemDetails': return 'github.cli.getWorkItemDetails'
    case 'github.createIssue': return 'github.cli.createIssue'
    case 'github.updateIssue': return 'github.cli.updateIssue'
    case 'github.addIssueComment': return 'github.cli.addIssueComment'
    case 'github.addPRReviewComment': return 'github.cli.addPrReviewComment'
    case 'github.addPRReviewCommentReply': return 'github.cli.addPrReviewCommentReply'
    case 'github.prChecks': return 'github.cli.prChecks'
    case 'github.prCheckDetails': return 'github.cli.prCheckDetails'
    case 'github.rerunPRChecks': return 'github.cli.rerunPrChecks'
    case 'github.prComments': return 'github.cli.prComments'
    case 'github.prFileContents': return 'github.cli.prFileContents'
    case 'github.setPRCommentReaction': return 'github.cli.setPrCommentReaction'
    case 'github.resolveReviewThread': return 'github.cli.resolveReviewThread'
    case 'github.mergePR': return 'github.cli.mergePr'
    case 'github.markPRReadyForReview': return 'github.cli.markPrReadyForReview'
    case 'github.updatePRState': return 'github.cli.updatePrState'
    case 'github.updatePRTitle': return 'github.cli.updatePrTitle'
    case 'github.setPRAutoMerge': return 'github.cli.setPrAutoMerge'
    case 'github.setPRFileViewed': return 'github.cli.setPrFileViewed'
    case 'github.requestPRReviewers': return 'github.cli.requestPrReviewers'
    case 'github.removePRReviewers': return 'github.cli.removePrReviewers'
    case 'github.listLabels': return 'github.cli.listLabels'
    case 'github.listAssignableUsers': return 'github.cli.listAssignableUsers'
    case 'github.listBindableAccounts': return 'github.cli.listBindableAccounts'
    case 'github.validateAccountBinding': return 'github.cli.validateAccountBinding'
    case 'github.project.listAccessible': return 'github.cli.project.listAccessible'
    case 'github.project.resolveRef': return 'github.cli.project.resolveRef'
    case 'github.project.listViews': return 'github.cli.project.listViews'
    case 'github.project.viewTable': return 'github.cli.project.viewTable'
    case 'github.project.updateItemField': return 'github.cli.project.updateItemField'
    case 'github.project.clearItemField': return 'github.cli.project.clearItemField'
    case 'github.project.workItemDetailsBySlug': return 'github.cli.project.workItemDetailsBySlug'
    case 'github.project.updateIssueBySlug': return 'github.cli.project.updateIssueBySlug'
    case 'github.project.updatePullRequestBySlug': return 'github.cli.project.updatePullRequestBySlug'
    case 'github.project.addIssueCommentBySlug': return 'github.cli.project.addIssueCommentBySlug'
    case 'github.project.updateIssueCommentBySlug': return 'github.cli.project.updateIssueCommentBySlug'
    case 'github.project.deleteIssueCommentBySlug': return 'github.cli.project.deleteIssueCommentBySlug'
    case 'github.project.listLabelsBySlug': return 'github.cli.project.listLabelsBySlug'
    case 'github.project.listAssignableUsersBySlug': return 'github.cli.project.listAssignableUsersBySlug'
    case 'github.project.listIssueTypesBySlug': return 'github.cli.project.listIssueTypesBySlug'
    case 'github.project.updateIssueTypeBySlug': return 'github.cli.project.updateIssueTypeBySlug'
    case 'hostedReview.forBranch': return 'github.cli.hostedReviewForBranch'
    case 'hostedReview.getCreationEligibility': return 'github.cli.getCreationEligibility'
    case 'hostedReview.create': return 'github.cli.createPr'
    case 'hostedReview.createStacked': return 'github.cli.createStackedPr'
    default: return null
  }
}

function ok<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: `harpia-gh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return String(error)
}

function makeProjectError(message: string): GitHubProjectViewError {
  const low = message.toLowerCase()
  const type: GitHubProjectViewError['type'] = low.includes('scope')
    ? 'scope_missing'
    : low.includes('auth') || low.includes('logged in')
      ? 'auth_required'
      : low.includes('rate limit')
        ? 'rate_limited'
        : low.includes('not found')
          ? 'not_found'
          : 'unknown'
  return { type, message }
}

async function resolveRepoPathParam(
  params: Record<string, unknown>,
  transport: HarpiaTransport
): Promise<Record<string, unknown>> {
  const directPath =
    typeof params.repoPath === 'string' && params.repoPath.trim()
      ? params.repoPath.trim()
      : typeof params.worktreePath === 'string' && params.worktreePath.trim()
        ? params.worktreePath.trim()
        : null
  if (directPath) {
    return { ...params, repoPath: directPath }
  }

  const rawRepo = typeof params.repo === 'string' ? params.repo.trim() : ''
  const explicitRepoId =
    typeof params.repoId === 'string' && params.repoId.trim()
      ? params.repoId.trim()
      : rawRepo.startsWith('id:')
        ? rawRepo.slice(3).trim()
        : null

  if (!explicitRepoId && rawRepo && !rawRepo.startsWith('id:')) {
    return { ...params, repoPath: rawRepo }
  }

  if (explicitRepoId) {
    const projects = await transport
      .call<ProjectRecord[]>('project.list', {})
      .catch(() => [] as ProjectRecord[])
    const matched = Array.isArray(projects)
      ? projects.find((proj) => proj.id === explicitRepoId)
      : undefined
    const resolvedPath = matched?.rootPath?.trim()
    if (resolvedPath) {
      return { ...params, repoPath: resolvedPath }
    }
  }

  return params
}

function normalizeRpcResult(method: string, raw: unknown): unknown {
  if (method === 'github.countWorkItems') {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw
    }
    const rec = asRecord(raw)
    if (typeof rec.count === 'number' && Number.isFinite(rec.count)) {
      return rec.count
    }
    return 0
  }

  if (
    method === 'github.listIssues' ||
    method === 'github.prChecks' ||
    method === 'github.prComments' ||
    method === 'github.listLabels' ||
    method === 'github.listAssignableUsers'
  ) {
    if (Array.isArray(raw)) return raw
    const rec = asRecord(raw)
    if (Array.isArray(rec.issues)) return rec.issues
    if (Array.isArray(rec.checks)) return rec.checks
    if (Array.isArray(rec.comments)) return rec.comments
    if (Array.isArray(rec.labels)) return rec.labels
    if (Array.isArray(rec.users)) return rec.users
    return []
  }

  if (
    method === 'github.setPRCommentReaction' ||
    method === 'github.resolveReviewThread' ||
    method === 'github.setPRFileViewed' ||
    method === 'github.updatePRTitle'
  ) {
    if (typeof raw === 'boolean') return raw
    return asRecord(raw).ok === true
  }

  if (method === 'github.listBindableAccounts') {
    const rec = asRecord(raw)
    const capability =
      rec.capability === 'supported' || rec.capability === 'unsupported'
        ? rec.capability
        : 'unknown'
    return {
      capability,
      accounts: Array.isArray(rec.accounts) ? rec.accounts : []
    } satisfies GhAccountBindingInventory
  }

  if (method === 'github.listWorkItems') {
    const rec = asRecord(raw)
    const sources = asRecord(rec.sources)
    return {
      items: Array.isArray(rec.items) ? rec.items : [],
      sources: {
        issues: (sources.issues as GitHubRepositoryIdentity | null) ?? null,
        prs: (sources.prs as GitHubRepositoryIdentity | null) ?? null,
        originCandidate: (sources.originCandidate as GitHubRepositoryIdentity | null) ?? null,
        upstreamCandidate: (sources.upstreamCandidate as GitHubRepositoryIdentity | null) ?? null
      },
      ...(rec.errors && typeof rec.errors === 'object' ? { errors: rec.errors } : {})
    }
  }

  if (method === 'github.prFileContents') {
    const rec = asRecord(raw)
    return {
      original: typeof rec.original === 'string' ? rec.original : '',
      modified: typeof rec.modified === 'string' ? rec.modified : '',
      originalIsBinary: rec.originalIsBinary === true,
      modifiedIsBinary: rec.modifiedIsBinary === true,
      ...(rec.originalTooLarge === true ? { originalTooLarge: true } : {}),
      ...(rec.modifiedTooLarge === true ? { modifiedTooLarge: true } : {})
    } satisfies GitHubPRFileContents
  }

  return raw
}

function buildFallbackResultForError(
  method: string,
  params: Record<string, unknown>,
  message: string
): unknown {
  if (method.startsWith('github.project.')) {
    return { ok: false, error: makeProjectError(message) }
  }

  switch (method) {
    case 'github.viewer':
    case 'github.repoSlug':
    case 'github.repoUpstream':
    case 'github.prForBranch':
    case 'github.issue':
    case 'github.workItem':
    case 'github.workItemByOwnerRepo':
    case 'github.workItemDetails':
    case 'github.prCheckDetails':
      return null

    case 'github.repoIssueSource':
      return { source: null }

    case 'github.countWorkItems':
      return 0

    case 'github.listIssues':
    case 'github.prChecks':
    case 'github.prComments':
    case 'github.listLabels':
    case 'github.listAssignableUsers':
      return []

    case 'github.listWorkItems':
      return {
        items: [],
        sources: {
          issues: null,
          prs: null,
          originCandidate: null,
          upstreamCandidate: null
        }
      }

    case 'github.prFileContents':
      return {
        original: '',
        modified: '',
        originalIsBinary: false,
        modifiedIsBinary: false
      } satisfies GitHubPRFileContents

    case 'github.setPRCommentReaction':
    case 'github.resolveReviewThread':
    case 'github.setPRFileViewed':
    case 'github.updatePRTitle':
      return false

    case 'github.listBindableAccounts':
      return {
        capability: 'unknown',
        accounts: []
      } satisfies GhAccountBindingInventory

    case 'github.validateAccountBinding':
      return {
        ok: false,
        error: 'gh_bound_account_unavailable',
        message
      } satisfies GhAccountBindingValidationResult

    case 'github.rateLimit':
      return { ok: false, error: message } satisfies GetRateLimitResult

    case 'github.diagnoseAuth':
      return {
        ghAvailable: false,
        activeAccount: null,
        accounts: [],
        envTokenInProcess: null,
        missingScopes: ['repo', 'read:org'],
        requiredScopes: ['repo', 'read:org'],
        hasKeyringFallback: false,
        requiredHost: typeof params.host === 'string' ? params.host : null,
        requiredHostAuthenticated: typeof params.host === 'string' ? false : null
      } satisfies GhAuthDiagnostic

    case 'hostedReview.forBranch':
      return params.reportReadOutcome === true
        ? { review: null, readOutcome: 'cached' }
        : null

    case 'hostedReview.getCreationEligibility':
      return {
        provider: 'unsupported',
        review: null,
        canCreate: false,
        blockedReason: 'auth_required',
        nextAction: 'authenticate',
        reviewLookupOutcome: 'unavailable',
        stackedCreationSupported: false
      } satisfies HostedReviewCreationEligibility

    case 'hostedReview.create':
    case 'hostedReview.createStacked':
      return {
        ok: false,
        code: 'unknown',
        error: message,
        reason: 'create_failed'
      } satisfies CreateHostedReviewResult

    default:
      return { ok: false, error: message }
  }
}

export async function handleGithubAndHostedReviewRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  const rustMethod = resolveGithubRustMethod(method)
  if (!rustMethod) {
    return null
  }

  const rawParams = asRecord(params)
  try {
    const resolvedParams = await resolveRepoPathParam(rawParams, transport)
    const result = await transport.call<unknown>(rustMethod, resolvedParams)
    return ok(normalizeRpcResult(method, result))
  } catch (error) {
    const msg = errorMessage(error)
    return ok(buildFallbackResultForError(method, rawParams, msg))
  }
}

function emptyGitHubCache(): GitHubCacheState {
  return { pr: {}, issue: {} }
}

function normalizeGitHubCache(raw: unknown): GitHubCacheState {
  const rec = asRecord(raw)
  const pr =
    rec.pr && typeof rec.pr === 'object' && !Array.isArray(rec.pr)
      ? (rec.pr as GitHubCacheState['pr'])
      : {}
  const issue =
    rec.issue && typeof rec.issue === 'object' && !Array.isArray(rec.issue)
      ? (rec.issue as GitHubCacheState['issue'])
      : {}
  return { pr, issue }
}

function readLocalStorageGitHubCache(): GitHubCacheState | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    const raw =
      window.localStorage.getItem(GITHUB_CACHE_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_GITHUB_CACHE_STORAGE_KEY)
    if (!raw) return null
    return normalizeGitHubCache(JSON.parse(raw))
  } catch {
    return null
  }
}

function writeLocalStorageGitHubCache(cache: GitHubCacheState): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(GITHUB_CACHE_STORAGE_KEY, JSON.stringify(cache))
  } catch {
    // Ignore storage quota errors in restricted WebViews.
  }
}

export function createDesktopGithubApis(
  transport: HarpiaTransport,
  runtimeClient?: Pick<HarpiaRuntimeClient, 'call'> | null
): DesktopGithubApis {
  let memoryCache: GitHubCacheState | null = null
  let refreshSequence = 0
  const prRefreshListeners = new Set<(event: GitHubPRRefreshEvent) => void>()
  const workItemMutatedListeners = new Set<(payload: WorkItemMutationPayload) => void>()
  let visibleRefreshCandidates: GitHubPRRefreshCandidate[] = []

  const invokeGithub = async <T>(method: string, params?: unknown): Promise<T> => {
    const handled = await handleGithubAndHostedReviewRpc(method, params, transport)
    if (handled && handled.ok) {
      return handled.result as T
    }
    if (runtimeClient) {
      const resp = await runtimeClient.call(method, params)
      if (resp.ok) {
        return resp.result as T
      }
      throw new Error(resp.error?.message ?? `RPC failed: ${method}`)
    }
    throw new Error(handled?.error?.message ?? `Unhandled GitHub RPC: ${method}`)
  }

  const emitPRRefreshEvent = (event: GitHubPRRefreshEvent): void => {
    for (const listener of prRefreshListeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  const emitWorkItemMutated = (payload: WorkItemMutationPayload): void => {
    for (const listener of workItemMutatedListeners) {
      try {
        listener(payload)
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  }

  const refreshPRNow: PreloadApi['gh']['refreshPRNow'] = async ({
    candidate,
    reason,
    userRefresh
  }): Promise<PRSnapshotReply> => {
    const acceptMergedFallbackPR = shouldAcceptMergedFallbackPR(candidate)
    const pr = await invokeGithub<PRInfo | null>('github.prForBranch', {
      repoPath: candidate.repoPath,
      repoId: candidate.repoId,
      branch: candidate.branch,
      linkedPRNumber: candidate.linkedPRNumber ?? null,
      ...(candidate.linkedPRUrl ? { linkedPRUrl: candidate.linkedPRUrl } : {}),
      fallbackPRNumber: candidate.fallbackPRNumber ?? null,
      currentHeadOid: candidate.currentHeadOid ?? null,
      ...(reason ? { reason } : {}),
      ...(userRefresh === true ? { userRefresh: true } : {}),
      ...(acceptMergedFallbackPR ? { acceptMergedFallbackPR: true } : {})
    })
    const fetchedAt = Date.now()
    const outcome: PRSnapshotReply = pr
      ? { kind: 'found', pr, fetchedAt }
      : { kind: 'no-pr', fetchedAt }

    if (memoryCache) {
      memoryCache.pr[candidate.cacheKey] = { data: pr, fetchedAt }
      writeLocalStorageGitHubCache(memoryCache)
    }

    refreshSequence += 1
    emitPRRefreshEvent({
      sequence: refreshSequence,
      reason: reason ?? 'manual',
      aliases: [candidate],
      requestStartedAt: fetchedAt,
      outcome
    })
    return outcome
  }

  const gh: PreloadApi['gh'] = {
    viewer: () => invokeGithub<GitHubViewer | null>('github.viewer', {}),
    repoSlug: (args) =>
      invokeGithub<{ owner: string; repo: string; host?: string } | null>('github.repoSlug', args),
    repoUpstream: (args) =>
      invokeGithub<{ owner: string; repo: string; host?: string } | null>(
        'github.repoUpstream',
        args
      ),
    prForBranch: ({ wakeWslDistro: _wake, ...args }) =>
      invokeGithub<PRInfo | null>('github.prForBranch', args),
    refreshPRNow,
    enqueuePRRefresh: async ({
      candidate,
      reason
    }): Promise<GitHubPRRefreshEnqueueResult | false> => {
      void refreshPRNow({ candidate, reason }).catch(() => {})
      return { kind: 'queued' }
    },
    reportVisiblePRRefreshCandidates: async ({ candidates }) => {
      visibleRefreshCandidates = Array.isArray(candidates) ? [...candidates] : []
      return visibleRefreshCandidates.length >= 0
    },
    onPRRefreshEvent: (callback) => {
      prRefreshListeners.add(callback)
      return () => {
        prRefreshListeners.delete(callback)
      }
    },
    issue: (args) => invokeGithub<IssueInfo | null>('github.issue', args),
    workItem: (args) =>
      invokeGithub<Omit<GitHubWorkItem, 'repoId'> | null>('github.workItem', args),
    workItemByOwnerRepo: ({ repo: ownerRepo, ...args }) =>
      invokeGithub<Omit<GitHubWorkItem, 'repoId'> | null>('github.workItemByOwnerRepo', {
        ...args,
        ownerRepo
      }),
    workItemDetails: (args) =>
      invokeGithub<GitHubWorkItemDetails | null>('github.workItemDetails', args),
    notifyWorkItemMutated: async (args) => {
      emitWorkItemMutated(args)
      return true
    },
    prFileContents: (args) =>
      invokeGithub<GitHubPRFileContents>('github.prFileContents', args),
    listIssues: (args) => invokeGithub<IssueInfo[]>('github.listIssues', args),
    createIssue: (args) => invokeGithub<GitHubCreateIssueResult>('github.createIssue', args),
    countWorkItems: ({ wakeWslDistro: _wake, ...args }) =>
      invokeGithub<number>('github.countWorkItems', args),
    listWorkItems: ({ wakeWslDistro: _wake, ...args }) =>
      invokeGithub<ListWorkItemsResult<Omit<GitHubWorkItem, 'repoId'>>>(
        'github.listWorkItems',
        args
      ),
    prChecks: ({ wakeWslDistro: _wake, ...args }) =>
      invokeGithub<PRCheckDetail[]>('github.prChecks', args),
    prCheckDetails: (args) =>
      invokeGithub<PRCheckRunDetails | null>('github.prCheckDetails', args),
    rerunPRChecks: (args) =>
      invokeGithub<GitHubRerunPRChecksResult>('github.rerunPRChecks', args),
    prComments: (args) => invokeGithub<PRComment[]>('github.prComments', args),
    setPRCommentReaction: (args) =>
      invokeGithub<boolean>('github.setPRCommentReaction', args),
    resolveReviewThread: (args) =>
      invokeGithub<boolean>('github.resolveReviewThread', args),
    setPRFileViewed: (args) => invokeGithub<boolean>('github.setPRFileViewed', args),
    updatePRTitle: (args) => invokeGithub<boolean>('github.updatePRTitle', args),
    mergePR: (args) =>
      invokeGithub<{ ok: true } | { ok: false; error: string }>('github.mergePR', args),
    markPRReadyForReview: (args) =>
      invokeGithub<{ ok: true } | { ok: false; error: string }>(
        'github.markPRReadyForReview',
        args
      ),
    setPRAutoMerge: (args) =>
      invokeGithub<{ ok: true } | { ok: false; error: string }>('github.setPRAutoMerge', args),
    updatePRState: (args) =>
      invokeGithub<{ ok: true } | { ok: false; error: string }>('github.updatePRState', args),
    requestPRReviewers: (args) =>
      invokeGithub<{ ok: true } | { ok: false; error: string }>(
        'github.requestPRReviewers',
        args
      ),
    removePRReviewers: (args) =>
      invokeGithub<{ ok: true } | { ok: false; error: string }>('github.removePRReviewers', args),
    updateIssue: (args) =>
      invokeGithub<
        { ok: true; bodyImageUrls?: Record<string, string> } | { ok: false; error: string }
      >('github.updateIssue', args),
    addIssueComment: (args) =>
      invokeGithub<GitHubCommentResult>('github.addIssueComment', args),
    addPRReviewCommentReply: (args) =>
      invokeGithub<GitHubCommentResult>('github.addPRReviewCommentReply', args),
    addPRReviewComment: (args) =>
      invokeGithub<GitHubCommentResult>('github.addPRReviewComment', args),
    listLabels: (args) => invokeGithub<string[]>('github.listLabels', args),
    listAssignableUsers: (args) =>
      invokeGithub<GitHubAssignableUser[]>('github.listAssignableUsers', args),
    onWorkItemMutated: (callback) => {
      workItemMutatedListeners.add(callback)
      return () => {
        workItemMutatedListeners.delete(callback)
      }
    },
    checkOrcaStarred: async () => null,
    starOrca: async () => false,
    rateLimit: (args) => invokeGithub<GetRateLimitResult>('github.rateLimit', args ?? {}),
    listBindableAccounts: (args) =>
      invokeGithub<GhAccountBindingInventory>('github.listBindableAccounts', args),
    validateAccountBinding: (args) =>
      invokeGithub<GhAccountBindingValidationResult>('github.validateAccountBinding', args),
    diagnoseAuth: (args) =>
      invokeGithub<GhAuthDiagnostic>('github.diagnoseAuth', args ?? {}),
    listAccessibleProjects: (args) =>
      invokeGithub<ListAccessibleProjectsResult>('github.project.listAccessible', args ?? {}),
    resolveProjectRef: (args) =>
      invokeGithub<ResolveProjectRefResult>('github.project.resolveRef', args),
    listProjectViews: (args) =>
      invokeGithub<ListProjectViewsResult>('github.project.listViews', args),
    getProjectViewTable: (args) =>
      invokeGithub<GetProjectViewTableResult>('github.project.viewTable', args),
    projectWorkItemDetailsBySlug: (args) =>
      invokeGithub<ProjectWorkItemDetailsBySlugResult>(
        'github.project.workItemDetailsBySlug',
        args
      ),
    updateProjectItemField: (args) =>
      invokeGithub<GitHubProjectMutationResult>('github.project.updateItemField', args),
    clearProjectItemField: (args) =>
      invokeGithub<GitHubProjectMutationResult>('github.project.clearItemField', args),
    updateIssueBySlug: (args) =>
      invokeGithub<GitHubProjectMutationResult>('github.project.updateIssueBySlug', args),
    updatePullRequestBySlug: (args) =>
      invokeGithub<GitHubProjectMutationResult>('github.project.updatePullRequestBySlug', args),
    addIssueCommentBySlug: (args) =>
      invokeGithub<GitHubProjectCommentMutationResult>(
        'github.project.addIssueCommentBySlug',
        args
      ),
    updateIssueCommentBySlug: (args) =>
      invokeGithub<GitHubProjectMutationResult>('github.project.updateIssueCommentBySlug', args),
    deleteIssueCommentBySlug: (args) =>
      invokeGithub<GitHubProjectMutationResult>('github.project.deleteIssueCommentBySlug', args),
    listLabelsBySlug: (args) =>
      invokeGithub<ListLabelsBySlugResult>('github.project.listLabelsBySlug', args),
    listAssignableUsersBySlug: (args) =>
      invokeGithub<ListAssignableUsersBySlugResult>(
        'github.project.listAssignableUsersBySlug',
        args
      ),
    listIssueTypesBySlug: (args) =>
      invokeGithub<ListIssueTypesBySlugResult>('github.project.listIssueTypesBySlug', args),
    updateIssueTypeBySlug: (args) =>
      invokeGithub<GitHubProjectMutationResult>('github.project.updateIssueTypeBySlug', args)
  }

  async function forBranch(
    args: HostedReviewForBranchArgs & { reportReadOutcome?: false }
  ): Promise<HostedReviewInfo | null>
  async function forBranch(args: HostedReviewForBranchArgs): Promise<HostedReviewForBranchReply>
  async function forBranch(args: HostedReviewForBranchArgs): Promise<HostedReviewForBranchReply> {
    const { wakeWslDistro: _wake, ...rest } = args
    return invokeGithub<HostedReviewForBranchReply>('hostedReview.forBranch', rest)
  }

  const hostedReview: PreloadApi['hostedReview'] = {
    forBranch,
    getCreationEligibility: ({ wakeWslDistro: _wake, ...args }) =>
      invokeGithub<HostedReviewCreationEligibility>('hostedReview.getCreationEligibility', args),
    create: (args) => invokeGithub<CreateHostedReviewResult>('hostedReview.create', args),
    createStacked: (args) =>
      invokeGithub<CreateStackedHostedReviewResult>('hostedReview.createStacked', args)
  }

  const cache: PreloadApi['cache'] = {
    getGitHub: async (): Promise<GitHubCacheState> => {
      if (memoryCache) {
        return memoryCache
      }
      const local = readLocalStorageGitHubCache()
      if (local) {
        memoryCache = local
        return local
      }
      try {
        const res = await transport.call<{ entries?: Record<string, unknown> } | Record<string, unknown>>(
          'settings.get',
          { keys: [GITHUB_CACHE_SETTINGS_KEY] }
        )
        const rec = asRecord(res)
        const entries = asRecord(rec.entries ?? rec)
        const stored = entries[GITHUB_CACHE_SETTINGS_KEY]
        if (stored && typeof stored === 'object') {
          memoryCache = normalizeGitHubCache(stored)
          writeLocalStorageGitHubCache(memoryCache)
          return memoryCache
        }
      } catch {
        // Fall through to empty cache when settings store has no entry yet.
      }
      memoryCache = emptyGitHubCache()
      return memoryCache
    },
    setGitHub: async ({ cache: nextCache }): Promise<void> => {
      const normalized = normalizeGitHubCache(nextCache)
      memoryCache = normalized
      writeLocalStorageGitHubCache(normalized)
      await transport
        .call('settings.set', {
          key: GITHUB_CACHE_SETTINGS_KEY,
          value: normalized
        })
        .catch(() => {})
    }
  }

  return { gh, hostedReview, cache }
}
