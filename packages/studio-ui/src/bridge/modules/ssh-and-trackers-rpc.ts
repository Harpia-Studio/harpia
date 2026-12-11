import type { HarpiaTransport, ProjectRecord } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type {
  BitbucketConnectResult,
  BitbucketConnectionStatus
} from '../../shared/bitbucket/bitbucket-credentials'
import type { FilesystemPathFlavor } from '../../shared/file-access/filesystem-path-flavor'
import type {
  GetGitLabRateLimitResult,
  GitLabAssignableUser,
  GitLabAuthDiagnostic,
  GitLabCommentResult,
  GitLabDiscussionResolveResult,
  GitLabIssueInfo,
  GitLabJobTraceResult,
  GitLabMRReviewersUpdateResult,
  GitLabProjectRef,
  GitLabRetryJobResult,
  GitLabTodo,
  GitLabViewer,
  GitLabWorkItem,
  GitLabWorkItemDetails,
  ListMergeRequestsResult,
  MRInfo
} from '../../shared/gitlab/gitlab-types'
import type { JiraFavouriteFilterList } from '../../shared/jira/jira-favourite-filters'
import type { JiraIssueSummaryGenerationResult } from '../../shared/jira/jira-issue-summary-generation'
import type { JiraQuickFilterState } from '../../shared/jira/jira-quick-filters'
import type { JiraSavedFilterState } from '../../shared/jira/jira-saved-filters'
import type {
  JiraComment,
  JiraConnectionStatus,
  JiraCreateField,
  JiraIssue,
  JiraIssueType,
  JiraPriority,
  JiraProject,
  JiraProjectStatusOrder,
  JiraTransition,
  JiraUser,
  JiraViewer
} from '../../shared/jira/jira-types'
import type {
  EnrichedDetectedPort,
  PortForwardEntry,
  SshConfigHostListResult,
  SshConfigHostResolution,
  SshConfigImportResult,
  SshConnectionState,
  SshTarget,
  SshTargetAddResult,
  UnrestoredPortForward
} from '../../shared/remote-runtime/ssh/ssh-types'
import type { RuntimeRpcResponse } from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = ['ssh', 'jira', 'gl', 'bitbucket'] as const

const RUNTIME_ID = 'harpia-local-runtime'
let rpcSeq = 0

export interface SshAndTrackersRuntimeClientLike {
  call?: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; force?: boolean }
  ) => Promise<RuntimeRpcResponse<T>>
}

export type DesktopSshAndTrackersApis = {
  ssh: PreloadApi['ssh']
  jira: PreloadApi['jira']
  gl: PreloadApi['gl']
  bitbucket: PreloadApi['bitbucket']
}

type SshStateListener = (data: { targetId: string; state: SshConnectionState }) => void
type SshTargetRemovedListener = (data: { targetId: string }) => void
type SshPortForwardsListener = (data: {
  targetId: string
  forwards: PortForwardEntry[]
  unrestored?: UnrestoredPortForward[]
}) => void
type SshDetectedPortsListener = (data: {
  targetId: string
  ports: EnrichedDetectedPort[]
}) => void
type SshCredentialRequestListener = (data: {
  requestId: string
  targetId: string
  kind: 'passphrase' | 'password' | 'keyboard-interactive'
  detail: string
  echo?: boolean
}) => void
type SshCredentialResolvedListener = (data: { requestId: string }) => void

function nextRpcId(): string {
  rpcSeq += 1
  return `harpia-ssh-trackers-${Date.now()}-${rpcSeq}`
}

function ok<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: nextRpcId(),
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: nextRpcId(),
    ok: false,
    error: { code, message },
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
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

async function resolveRepoPathParam(
  params: Record<string, unknown>,
  transport: HarpiaTransport
): Promise<Record<string, unknown>> {
  const direct = asString(params.repoPath) ?? asString(params.worktreePath)
  if (direct) {
    return { ...params, repoPath: direct }
  }
  const rawRepo = asString(params.repo) ?? ''
  const repoId =
    asString(params.repoId) ?? (rawRepo.startsWith('id:') ? rawRepo.slice(3).trim() : null)
  if (!repoId && rawRepo && !rawRepo.startsWith('id:')) {
    return { ...params, repoPath: rawRepo }
  }
  if (repoId) {
    const projects = await transport
      .call<ProjectRecord[]>('project.list', {})
      .catch(() => [] as ProjectRecord[])
    const matched = Array.isArray(projects)
      ? projects.find((proj) => proj.id === repoId)
      : undefined
    const rootPath = matched?.rootPath?.trim()
    if (rootPath) {
      return { ...params, repoPath: rootPath }
    }
  }
  return params
}

function normalizeJiraIssueArray(raw: unknown): JiraIssue[] {
  if (Array.isArray(raw)) {
    return raw as JiraIssue[]
  }
  const rec = asRecord(raw)
  if (Array.isArray(rec.issues)) {
    return rec.issues as JiraIssue[]
  }
  return []
}

function normalizeJiraConnectionStatus(raw: unknown): JiraConnectionStatus {
  const rec = asRecord(raw)
  const connected = Boolean(rec.connected)
  const viewer =
    rec.viewer && typeof rec.viewer === 'object' && !Array.isArray(rec.viewer)
      ? (rec.viewer as JiraViewer)
      : null
  const sites = Array.isArray(rec.sites) ? (rec.sites as JiraConnectionStatus['sites']) : []
  return {
    connected,
    viewer,
    sites,
    activeSiteId: typeof rec.activeSiteId === 'string' ? rec.activeSiteId : null,
    selectedSiteId: typeof rec.selectedSiteId === 'string' ? rec.selectedSiteId : null,
    ...(typeof rec.credentialError === 'string' ? { credentialError: rec.credentialError } : {}),
    credentialProtection:
      rec.credentialProtection === 'sealed' || rec.credentialProtection === 'plaintext'
        ? rec.credentialProtection
        : null,
    supportsScopedTokens: rec.supportsScopedTokens !== false
  }
}

function normalizeJiraQuickFilterPayload(raw: unknown): JiraQuickFilterState & { filters: string[] } {
  const rec = asRecord(raw)
  const list = Array.isArray(rec.statuses)
    ? rec.statuses
    : Array.isArray(rec.filters)
      ? rec.filters
      : []
  const statuses = list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return { statuses, filters: statuses }
}

function normalizeJiraSavedFilterPayload(raw: unknown): JiraSavedFilterState {
  const rec = asRecord(raw)
  const filters = Array.isArray(rec.filters) ? (rec.filters as JiraSavedFilterState['filters']) : []
  const activeFilterId =
    typeof rec.activeFilterId === 'string' && filters.some((f) => f.id === rec.activeFilterId)
      ? rec.activeFilterId
      : null
  return { filters, activeFilterId }
}

function normalizeBitbucketStatus(raw: unknown): BitbucketConnectionStatus {
  const rec = asRecord(raw)
  const source =
    rec.source === 'stored' || rec.source === 'environment' || rec.source === 'none'
      ? rec.source
      : rec.configured
        ? 'stored'
        : 'none'
  const authMode = rec.authMode === 'token' || rec.authMode === 'basic' ? rec.authMode : null
  const credentialProtection =
    rec.credentialProtection === 'sealed' || rec.credentialProtection === 'plaintext'
      ? rec.credentialProtection
      : null
  return {
    configured: Boolean(rec.configured),
    credentialProtection,
    source,
    account: typeof rec.account === 'string' ? rec.account : null,
    authMode,
    email: typeof rec.email === 'string' ? rec.email : null,
    baseUrl: typeof rec.baseUrl === 'string' ? rec.baseUrl : null
  }
}

function resolveSshRustMethod(method: string): string | null {
  switch (method) {
    case 'ssh.listTargetSummaries': return 'ssh.ext.listTargetSummaries'
    case 'ssh.listTargets': return 'ssh.ext.listTargets'
    case 'ssh.listRemovedTargetLabels': return 'ssh.ext.listRemovedTargetLabels'
    case 'ssh.addTarget': return 'ssh.ext.addTarget'
    case 'ssh.updateTarget': return 'ssh.ext.updateTarget'
    case 'ssh.checkRemoveTarget': return 'ssh.ext.checkRemoveTarget'
    case 'ssh.removeTarget': return 'ssh.ext.removeTarget'
    case 'ssh.importConfig': return 'ssh.ext.importConfig'
    case 'ssh.listConfigHosts': return 'ssh.ext.listConfigHosts'
    case 'ssh.resolveConfigHost': return 'ssh.ext.resolveConfigHost'
    case 'ssh.testConnection': return 'ssh.ext.testConnection'
    case 'ssh.connect': return 'ssh.ext.connect'
    case 'ssh.disconnect': return 'ssh.ext.disconnect'
    case 'ssh.browseDir': return 'ssh.ext.browseDir'
    case 'ssh.addPortForward': return 'ssh.ext.addPortForward'
    case 'ssh.updatePortForward': return 'ssh.ext.updatePortForward'
    case 'ssh.removePortForward': return 'ssh.ext.removePortForward'
    case 'ssh.ensurePortForward': return 'ssh.ext.ensurePortForward'
    case 'ssh.listPortForwards': return 'ssh.ext.listPortForwards'
    case 'ssh.listUnrestoredPortForwards': return 'ssh.ext.listUnrestoredPortForwards'
    case 'ssh.removeSavedPortForward': return 'ssh.ext.removeSavedPortForward'
    case 'ssh.listDetectedPorts': return 'ssh.ext.listDetectedPorts'
    case 'ssh.needsPassphrasePrompt': return 'ssh.ext.needsPassphrasePrompt'
    case 'ssh.submitCredential': return 'ssh.ext.submitCredential'
    default: return null
  }
}

function resolveJiraRustMethod(method: string): string | null {
  switch (method) {
    case 'jira.connect': return 'jira.ext.connect'
    case 'jira.disconnect': return 'jira.ext.disconnect'
    case 'jira.status':
    case 'jira.readStatus': return 'jira.ext.readStatus'
    case 'jira.testConnection': return 'jira.ext.testConnection'
    case 'jira.selectSite': return 'jira.ext.selectSite'
    case 'jira.listProjects': return 'jira.ext.listProjects'
    case 'jira.getIssue': return 'jira.ext.getIssue'
    case 'jira.lookupIssueSummary': return 'jira.ext.lookupIssueSummary'
    case 'jira.issueComments': return 'jira.ext.issueComments'
    case 'jira.createIssue': return 'jira.ext.createIssue'
    case 'jira.updateIssue': return 'jira.ext.updateIssue'
    case 'jira.addIssueComment': return 'jira.ext.addIssueComment'
    case 'jira.listTransitions': return 'jira.ext.listTransitions'
    case 'jira.listIssueTypes': return 'jira.ext.listIssueTypes'
    case 'jira.listPriorities': return 'jira.ext.listPriorities'
    case 'jira.listAssignableUsers':
    case 'jira.listAssignableUsersForProject': return 'jira.ext.listAssignableUsers'
    case 'jira.searchUsers': return 'jira.ext.searchUsers'
    case 'jira.listCreateFields': return 'jira.ext.listCreateFields'
    case 'jira.listFavouriteFilters': return 'jira.ext.listFavouriteFilters'
    case 'jira.getProjectStatusOrder': return 'jira.ext.getProjectStatusOrder'
    case 'jira.generateIssueSummary': return 'jira.ext.generateIssueSummary'
    case 'jira.cancelGenerateIssueSummary': return 'jira.ext.cancelGenerateIssueSummary'
    default: return null
  }
}

function resolveGitLabRustMethod(method: string): string | null {
  switch (method) {
    case 'gitlab.connect': return 'gitlab.ext.connect'
    case 'gitlab.disconnect': return 'gitlab.ext.disconnect'
    case 'gitlab.status': return 'gitlab.ext.status'
    case 'gitlab.diagnoseAuth': return 'gitlab.ext.diagnoseAuth'
    case 'gitlab.viewer': return 'gitlab.ext.viewer'
    case 'gitlab.rateLimit': return 'gitlab.ext.rateLimit'
    case 'gitlab.projectSlug': return 'gitlab.ext.projectSlug'
    case 'gitlab.mrForBranch': return 'gitlab.ext.mrForBranch'
    case 'gitlab.mr':
    case 'gitlab.getMR': return 'gitlab.ext.getMR'
    case 'gitlab.listMRs': return 'gitlab.ext.listMRs'
    case 'gitlab.listWorkItems': return 'gitlab.ext.listWorkItems'
    case 'gitlab.updateMR': return 'gitlab.ext.updateMR'
    case 'gitlab.updateMRState': return 'gitlab.ext.updateMRState'
    case 'gitlab.mergeMR': return 'gitlab.ext.mergeMR'
    case 'gitlab.addMRComment': return 'gitlab.ext.addMRComment'
    case 'gitlab.listIssues': return 'gitlab.ext.listIssues'
    case 'gitlab.createIssue': return 'gitlab.ext.createIssue'
    case 'gitlab.updateIssue': return 'gitlab.ext.updateIssue'
    case 'gitlab.addIssueComment': return 'gitlab.ext.addIssueComment'
    case 'gitlab.listLabels': return 'gitlab.ext.listLabels'
    case 'gitlab.listAssignableUsers': return 'gitlab.ext.listAssignableUsers'
    case 'gitlab.todos': return 'gitlab.ext.todos'
    case 'gitlab.workItemDetails': return 'gitlab.ext.workItemDetails'
    case 'gitlab.jobTrace': return 'gitlab.ext.jobTrace'
    case 'gitlab.retryJob': return 'gitlab.ext.retryJob'
    default: return null
  }
}

function resolveBitbucketRustMethod(method: string): string | null {
  switch (method) {
    case 'bitbucket.connect': return 'bitbucket.ext.connect'
    case 'bitbucket.disconnect': return 'bitbucket.ext.disconnect'
    case 'bitbucket.status': return 'bitbucket.ext.status'
    case 'bitbucket.listPRs': return 'bitbucket.ext.listPRs'
    default: return null
  }
}

/**
 * Handles every `ssh.*`, `jira.*`, `ui.*Jira*`, `gitlab.*`, and `bitbucket.*` runtime RPC
 * by routing through Rust `ssh.ext.*`, `jira.ext.*`, `gitlab.ext.*`, and `bitbucket.ext.*`.
 * Returns `null` for methods outside this module.
 */
export async function handleSshAndTrackersRpc(
  method: string,
  params: Record<string, unknown>,
  transport: HarpiaTransport
): Promise<RuntimeRpcResponse<unknown> | null> {
  const p = asRecord(params)

  // --- SSH ---
  if (method === 'ssh.getState') {
    try {
      const raw = await transport.call<unknown>('ssh.ext.getState', p)
      if (
        raw &&
        typeof raw === 'object' &&
        ('state' in raw || 'hosts' in raw || 'connections' in raw || 'targets' in raw)
      ) {
        return ok(raw)
      }
    } catch {
      // Fall back to remote.ssh.list below.
    }
    const hosts = await transport.call<unknown>('remote.ssh.list', {}).catch(() => [])
    return ok({
      state: null,
      hosts: Array.isArray(hosts) ? hosts : [],
      connections: []
    })
  }

  const sshRustMethod = resolveSshRustMethod(method)
  if (sshRustMethod) {
    try {
      const res = await transport.call<unknown>(sshRustMethod, p)
      return ok(res)
    } catch (e) {
      return err('ssh_rpc_failed', errorMessage(e))
    }
  }

  // --- Jira filters (`ui.*Jira*` and `jira.*QuickFilters` / `jira.*SavedFilters`) ---
  if (method === 'ui.getJiraQuickFilters' || method === 'jira.getQuickFilters') {
    try {
      const raw = await transport.call<unknown>('jira.ext.getQuickFilters', {})
      return ok(normalizeJiraQuickFilterPayload(raw))
    } catch (e) {
      return err('jira_quick_filters_failed', errorMessage(e))
    }
  }

  if (method === 'ui.setJiraQuickFilters' || method === 'jira.setQuickFilters') {
    try {
      const raw = await transport.call<unknown>('jira.ext.setQuickFilters', p)
      return ok(normalizeJiraQuickFilterPayload(raw))
    } catch (e) {
      return err('jira_quick_filters_failed', errorMessage(e))
    }
  }

  if (method === 'ui.getJiraSavedFilters' || method === 'jira.getSavedFilters') {
    try {
      const raw = await transport.call<unknown>('jira.ext.getSavedFilters', {})
      return ok(normalizeJiraSavedFilterPayload(raw))
    } catch (e) {
      return err('jira_saved_filters_failed', errorMessage(e))
    }
  }

  if (method === 'ui.mutateJiraSavedFilters') {
    try {
      const raw = await transport.call<unknown>('jira.ext.mutateSavedFilters', p)
      return ok(normalizeJiraSavedFilterPayload(raw))
    } catch (e) {
      return err('jira_saved_filters_failed', errorMessage(e))
    }
  }

  // --- Jira ---
  if (method === 'jira.attachmentImage') {
    return ok(null)
  }

  if (method === 'jira.listIssues' || method === 'jira.searchIssues') {
    const rustMethod = method === 'jira.listIssues' ? 'jira.ext.listIssues' : 'jira.ext.searchIssues'
    try {
      const raw = await transport.call<unknown>(rustMethod, p)
      const issues = normalizeJiraIssueArray(raw)
      return ok({ issues, total: issues.length, hasMore: false })
    } catch (e) {
      return err('jira_issues_failed', errorMessage(e))
    }
  }

  const jiraRustMethod = resolveJiraRustMethod(method)
  if (jiraRustMethod) {
    try {
      const raw = await transport.call<unknown>(jiraRustMethod, p)
      if (method === 'jira.status' || method === 'jira.readStatus' || method === 'jira.selectSite') {
        const status = normalizeJiraConnectionStatus(raw)
        return ok({ ...status, authenticated: status.connected })
      }
      if (
        method === 'jira.listProjects' ||
        method === 'jira.issueComments' ||
        method === 'jira.listTransitions' ||
        method === 'jira.listIssueTypes' ||
        method === 'jira.listPriorities' ||
        method === 'jira.listAssignableUsers' ||
        method === 'jira.listAssignableUsersForProject' ||
        method === 'jira.searchUsers' ||
        method === 'jira.listCreateFields' ||
        method === 'jira.listFavouriteFilters' ||
        method === 'jira.getProjectStatusOrder'
      ) {
        if (Array.isArray(raw)) return ok(raw)
        const rec = asRecord(raw)
        for (const key of ['projects', 'comments', 'transitions', 'issueTypes', 'priorities', 'users', 'fields', 'filters', 'statuses', 'items']) {
          if (Array.isArray(rec[key])) return ok(rec[key])
        }
        return ok([])
      }
      return ok(raw)
    } catch (e) {
      return err('jira_rpc_failed', errorMessage(e))
    }
  }

  // --- GitLab ---
  const gitlabRustMethod = resolveGitLabRustMethod(method)
  if (gitlabRustMethod) {
    try {
      const resolvedParams = await resolveRepoPathParam(p, transport)
      const raw = await transport.call<unknown>(gitlabRustMethod, resolvedParams)
      return ok(raw)
    } catch (e) {
      return err('gitlab_rpc_failed', errorMessage(e))
    }
  }

  // --- Bitbucket ---
  const bitbucketRustMethod = resolveBitbucketRustMethod(method)
  if (bitbucketRustMethod) {
    try {
      const resolvedParams = await resolveRepoPathParam(p, transport)
      const raw = await transport.call<unknown>(bitbucketRustMethod, resolvedParams)
      if (method === 'bitbucket.status') {
        const status = normalizeBitbucketStatus(raw)
        return ok({ ...status, authenticated: status.configured })
      }
      return ok(raw)
    } catch (e) {
      return err('bitbucket_rpc_failed', errorMessage(e))
    }
  }

  return null
}

/**
 * Creates Desktop `window.api.ssh`, `window.api.jira`, `window.api.gl`, and `window.api.bitbucket`
 * backed directly by Rust `ssh.ext.*`, `jira.ext.*`, `gitlab.ext.*`, and `bitbucket.ext.*`.
 */
export function createDesktopSshAndTrackersApis(
  transport: HarpiaTransport,
  _runtimeClient?: SshAndTrackersRuntimeClientLike
): DesktopSshAndTrackersApis {
  const stateListeners = new Set<SshStateListener>()
  const targetRemovedListeners = new Set<SshTargetRemovedListener>()
  const portForwardsListeners = new Set<SshPortForwardsListener>()
  const detectedPortsListeners = new Set<SshDetectedPortsListener>()
  const credentialRequestListeners = new Set<SshCredentialRequestListener>()
  const credentialResolvedListeners = new Set<SshCredentialResolvedListener>()

  const emitStateChanged = (targetId: string, state: SshConnectionState): void => {
    for (const cb of stateListeners) {
      cb({ targetId, state })
    }
  }

  const emitTargetRemoved = (targetId: string): void => {
    for (const cb of targetRemovedListeners) {
      cb({ targetId })
    }
  }

  const emitPortForwardsChanged = async (targetId: string): Promise<void> => {
    if (portForwardsListeners.size === 0) return
    const [forwards, unrestored] = await Promise.all([
      transport
        .call<PortForwardEntry[]>('ssh.ext.listPortForwards', { targetId })
        .catch(() => [] as PortForwardEntry[]),
      transport
        .call<UnrestoredPortForward[]>('ssh.ext.listUnrestoredPortForwards', { targetId })
        .catch(() => [] as UnrestoredPortForward[])
    ])
    for (const cb of portForwardsListeners) {
      cb({
        targetId,
        forwards: Array.isArray(forwards) ? forwards : [],
        unrestored: Array.isArray(unrestored) ? unrestored : []
      })
    }
  }

  // -------------------------------------------------------------------------
  // Desktop `window.api.ssh`
  // -------------------------------------------------------------------------
  const ssh: PreloadApi['ssh'] = {
    listTargets: async () => {
      const raw = await transport.call<unknown>('ssh.ext.listTargets', {})
      return Array.isArray(raw) ? (raw as SshTarget[]) : []
    },
    listRemovedTargetLabels: async () => {
      const raw = asRecord(await transport.call<unknown>('ssh.ext.listRemovedTargetLabels', {}))
      return asRecord(raw.labels) as Record<string, string>
    },
    addTarget: async (args) => {
      const raw = await transport.call<SshTargetAddResult>('ssh.ext.addTarget', {
        target: args.target
      })
      return raw
    },
    updateTarget: async (args) => {
      return transport.call<SshTarget>('ssh.ext.updateTarget', {
        id: args.id,
        updates: args.updates
      })
    },
    removeTarget: async (args) => {
      await transport.call('ssh.ext.removeTarget', { id: args.id })
      emitTargetRemoved(args.id)
    },
    checkRemoveTarget: async (args) => {
      await transport.call('ssh.ext.checkRemoveTarget', { id: args.id })
    },
    importConfig: async (args) => {
      return transport.call<SshConfigImportResult>('ssh.ext.importConfig', {
        reAdopt: args?.reAdopt === true
      })
    },
    listConfigHosts: async (args) => {
      return transport.call<SshConfigHostListResult>('ssh.ext.listConfigHosts', {
        ...(args?.query !== undefined ? { query: args.query } : {}),
        ...(args?.refresh !== undefined ? { refresh: args.refresh } : {})
      })
    },
    resolveConfigHost: async (args) => {
      return transport.call<SshConfigHostResolution | null>('ssh.ext.resolveConfigHost', {
        alias: args.alias
      })
    },
    connect: async (args) => {
      const raw = asRecord(
        await transport.call<unknown>('ssh.ext.connect', {
          targetId: args.targetId,
          automatic: args.automatic === true
        })
      )
      const state =
        raw.state && typeof raw.state === 'object' ? (raw.state as SshConnectionState) : null
      if (state) {
        emitStateChanged(args.targetId, state)
      }
      await emitPortForwardsChanged(args.targetId)
      return state
    },
    disconnect: async (args) => {
      const raw = asRecord(
        await transport.call<unknown>('ssh.ext.disconnect', { targetId: args.targetId })
      )
      const state =
        raw.state && typeof raw.state === 'object'
          ? (raw.state as SshConnectionState)
          : {
              targetId: args.targetId,
              status: 'disconnected' as const,
              error: null,
              reconnectAttempt: 0
            }
      emitStateChanged(args.targetId, state)
      await emitPortForwardsChanged(args.targetId)
    },
    getState: async (args) => {
      const raw = asRecord(
        await transport.call<unknown>('ssh.ext.getState', { targetId: args.targetId })
      )
      return raw.state && typeof raw.state === 'object' ? (raw.state as SshConnectionState) : null
    },
    needsPassphrasePrompt: async (args) => {
      const raw = await transport.call<unknown>('ssh.ext.needsPassphrasePrompt', {
        targetId: args.targetId
      })
      return Boolean(raw)
    },
    testConnection: async (args) => {
      const raw = asRecord(
        await transport.call<unknown>('ssh.ext.testConnection', { targetId: args.targetId })
      )
      const state =
        raw.state && typeof raw.state === 'object' ? (raw.state as SshConnectionState) : undefined
      return {
        success: Boolean(raw.success),
        ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
        ...(state ? { state } : {})
      }
    },
    onStateChanged: (callback) => {
      stateListeners.add(callback)
      return () => {
        stateListeners.delete(callback)
      }
    },
    onTargetRemoved: (callback) => {
      targetRemovedListeners.add(callback)
      return () => {
        targetRemovedListeners.delete(callback)
      }
    },
    addPortForward: async (args) => {
      const entry = await transport.call<PortForwardEntry>('ssh.ext.addPortForward', args)
      await emitPortForwardsChanged(args.targetId)
      return entry
    },
    ensurePortForward: async (args) => {
      const res = await transport.call<{ entry: PortForwardEntry; created: boolean }>(
        'ssh.ext.ensurePortForward',
        args
      )
      if (res.created) {
        await emitPortForwardsChanged(args.targetId)
      }
      return res
    },
    updatePortForward: async (args) => {
      const entry = await transport.call<PortForwardEntry>('ssh.ext.updatePortForward', args)
      await emitPortForwardsChanged(args.targetId)
      return entry
    },
    removePortForward: async (args) => {
      const removed = await transport.call<PortForwardEntry | null>('ssh.ext.removePortForward', {
        id: args.id
      })
      if (removed?.connectionId) {
        await emitPortForwardsChanged(removed.connectionId)
      }
      return removed ?? null
    },
    listPortForwards: async (args) => {
      const raw = await transport.call<unknown>('ssh.ext.listPortForwards', args ?? {})
      return Array.isArray(raw) ? (raw as PortForwardEntry[]) : []
    },
    listUnrestoredPortForwards: async (args) => {
      const raw = await transport.call<unknown>('ssh.ext.listUnrestoredPortForwards', args)
      return Array.isArray(raw) ? (raw as UnrestoredPortForward[]) : []
    },
    removeSavedPortForward: async (args) => {
      await transport.call('ssh.ext.removeSavedPortForward', args)
      await emitPortForwardsChanged(args.targetId)
    },
    listDetectedPorts: async (args) => {
      const raw = await transport.call<unknown>('ssh.ext.listDetectedPorts', args)
      return Array.isArray(raw) ? (raw as EnrichedDetectedPort[]) : []
    },
    onPortForwardsChanged: (callback) => {
      portForwardsListeners.add(callback)
      return () => {
        portForwardsListeners.delete(callback)
      }
    },
    onDetectedPortsChanged: (callback) => {
      detectedPortsListeners.add(callback)
      return () => {
        detectedPortsListeners.delete(callback)
      }
    },
    browseDir: async (args) => {
      const raw = asRecord(await transport.call<unknown>('ssh.ext.browseDir', args))
      const entries = Array.isArray(raw.entries)
        ? (raw.entries as { name: string; isDirectory: boolean }[])
        : []
      const pathFlavor: FilesystemPathFlavor = raw.pathFlavor === 'win32' ? 'win32' : 'posix'
      return {
        entries,
        resolvedPath: typeof raw.resolvedPath === 'string' ? raw.resolvedPath : args.dirPath,
        pathFlavor
      }
    },
    onCredentialRequest: (callback) => {
      credentialRequestListeners.add(callback)
      return () => {
        credentialRequestListeners.delete(callback)
      }
    },
    onCredentialResolved: (callback) => {
      credentialResolvedListeners.add(callback)
      return () => {
        credentialResolvedListeners.delete(callback)
      }
    },
    submitCredential: async (args) => {
      await transport.call('ssh.ext.submitCredential', args)
      for (const cb of credentialResolvedListeners) {
        cb({ requestId: args.requestId })
      }
    }
  }

  // -------------------------------------------------------------------------
  // Desktop `window.api.jira`
  // -------------------------------------------------------------------------
  const canceledJiraSearches = new Set<string>()

  const jira: PreloadApi['jira'] = {
    connect: async (args) => {
      return transport.call<{ ok: true; viewer: JiraViewer } | { ok: false; error: string }>(
        'jira.ext.connect',
        args
      )
    },
    disconnect: async (args) => {
      await transport.call('jira.ext.disconnect', args ?? {})
    },
    selectSite: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.selectSite', args)
      return normalizeJiraConnectionStatus(raw)
    },
    status: async () => {
      const raw = await transport.call<unknown>('jira.ext.readStatus', {})
      return normalizeJiraConnectionStatus(raw)
    },
    readStatus: async () => {
      const raw = await transport.call<unknown>('jira.ext.readStatus', {})
      return normalizeJiraConnectionStatus(raw)
    },
    testConnection: async (args) => {
      return transport.call<{ ok: true; viewer: JiraViewer } | { ok: false; error: string }>(
        'jira.ext.testConnection',
        args ?? {}
      )
    },
    searchIssues: async ({ requestId, ...args }) => {
      if (requestId && canceledJiraSearches.delete(requestId)) {
        return []
      }
      const raw = await transport.call<unknown>('jira.ext.searchIssues', args)
      if (requestId && canceledJiraSearches.delete(requestId)) {
        return []
      }
      return normalizeJiraIssueArray(raw)
    },
    cancelSearchIssues: async ({ requestId }) => {
      if (requestId) {
        canceledJiraSearches.add(requestId)
      }
    },
    listIssues: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listIssues', args ?? {})
      return normalizeJiraIssueArray(raw)
    },
    getIssue: async (args) => {
      const raw = await transport.call<JiraIssue | null>('jira.ext.getIssue', args)
      return raw ?? null
    },
    lookupIssueSummary: async ({ requestId, ...args }) => {
      if (requestId && canceledJiraSearches.delete(requestId)) {
        return null
      }
      const raw = await transport.call<JiraIssue | null>('jira.ext.lookupIssueSummary', args)
      return raw ?? null
    },
    cancelIssueSummary: async ({ requestId }) => {
      if (requestId) {
        canceledJiraSearches.add(requestId)
      }
    },
    createIssue: async (args) => {
      return transport.call<
        { ok: true; id: string; key: string; url: string } | { ok: false; error: string }
      >('jira.ext.createIssue', args)
    },
    generateIssueSummary: async (args) => {
      return transport.call<JiraIssueSummaryGenerationResult>(
        'jira.ext.generateIssueSummary',
        args
      )
    },
    cancelGenerateIssueSummary: async (args) => {
      await transport.call('jira.ext.cancelGenerateIssueSummary', args)
    },
    updateIssue: async (args) => {
      return transport.call<{ ok: true } | { ok: false; error: string }>(
        'jira.ext.updateIssue',
        args
      )
    },
    addIssueComment: async (args) => {
      return transport.call<{ ok: true; id: string } | { ok: false; error: string }>(
        'jira.ext.addIssueComment',
        args
      )
    },
    issueComments: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.issueComments', args)
      return Array.isArray(raw) ? (raw as JiraComment[]) : []
    },
    listProjects: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listProjects', args ?? {})
      return Array.isArray(raw) ? (raw as JiraProject[]) : []
    },
    listFavouriteFilters: async (args) => {
      const raw = asRecord(await transport.call<unknown>('jira.ext.listFavouriteFilters', args))
      return {
        filters: Array.isArray(raw.filters)
          ? (raw.filters as JiraFavouriteFilterList['filters'])
          : [],
        truncated: Boolean(raw.truncated)
      }
    },
    listIssueTypes: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listIssueTypes', args)
      return Array.isArray(raw) ? (raw as JiraIssueType[]) : []
    },
    listCreateFields: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listCreateFields', args)
      return Array.isArray(raw) ? (raw as JiraCreateField[]) : []
    },
    listPriorities: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listPriorities', args ?? {})
      return Array.isArray(raw) ? (raw as JiraPriority[]) : []
    },
    listAssignableUsers: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listAssignableUsers', args)
      return Array.isArray(raw) ? (raw as JiraUser[]) : []
    },
    listAssignableUsersForProject: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listAssignableUsers', args)
      return Array.isArray(raw) ? (raw as JiraUser[]) : []
    },
    searchUsers: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.searchUsers', args ?? {})
      return Array.isArray(raw) ? (raw as JiraUser[]) : []
    },
    listTransitions: async (args) => {
      const raw = await transport.call<unknown>('jira.ext.listTransitions', args)
      return Array.isArray(raw) ? (raw as JiraTransition[]) : []
    },
    getProjectStatusOrder: async (args) => {
      const raw = asRecord(await transport.call<unknown>('jira.ext.getProjectStatusOrder', args))
      return {
        statusIdsByColumn: Array.isArray(raw.statusIdsByColumn)
          ? (raw.statusIdsByColumn as string[][])
          : [],
        ...(Array.isArray(raw.columns)
          ? { columns: raw.columns as JiraProjectStatusOrder['columns'] }
          : {})
      }
    }
  }

  // -------------------------------------------------------------------------
  // Desktop `window.api.gl` (GitLab)
  // -------------------------------------------------------------------------
  const glCall = async <TResult>(
    rustMethod: string,
    args?: Record<string, unknown>
  ): Promise<TResult> => {
    const resolved = args ? await resolveRepoPathParam(args, transport) : {}
    return transport.call<TResult>(rustMethod, resolved)
  }

  const gl: PreloadApi['gl'] = {
    viewer: () => glCall<GitLabViewer | null>('gitlab.ext.viewer'),
    diagnoseAuth: () => glCall<GitLabAuthDiagnostic>('gitlab.ext.diagnoseAuth'),
    rateLimit: (args) =>
      glCall<GetGitLabRateLimitResult>('gitlab.ext.rateLimit', (args ?? {}) as Record<string, unknown>),
    projectSlug: (args) =>
      glCall<GitLabProjectRef | null>('gitlab.ext.projectSlug', args as Record<string, unknown>),
    mrForBranch: (args) =>
      glCall<MRInfo | null>('gitlab.ext.mrForBranch', args as Record<string, unknown>),
    mr: (args) => glCall<MRInfo | null>('gitlab.ext.getMR', args as Record<string, unknown>),
    listMRs: (args) =>
      glCall<ListMergeRequestsResult>('gitlab.ext.listMRs', args as Record<string, unknown>),
    listWorkItems: (args) =>
      glCall<ListMergeRequestsResult>('gitlab.ext.listWorkItems', args as Record<string, unknown>),
    issue: async (args) => {
      const details = await glCall<GitLabWorkItemDetails | null>('gitlab.ext.workItemDetails', {
        ...(args as Record<string, unknown>),
        iid: args.number,
        type: 'issue'
      })
      if (!details) return null
      const item = details.item
      const state: GitLabIssueInfo['state'] = item.state === 'closed' ? 'closed' : 'opened'
      return {
        number: item.number,
        title: item.title,
        state,
        url: item.url,
        labels: item.labels,
        updatedAt: item.updatedAt,
        description: details.body,
        author: item.author
      }
    },
    listIssues: (args) =>
      glCall<{ items: GitLabWorkItem[]; totalPages?: number }>(
        'gitlab.ext.listIssues',
        args as Record<string, unknown>
      ),
    createIssue: (args) =>
      glCall<{ ok: true; number: number; url: string } | { ok: false; error: string }>(
        'gitlab.ext.createIssue',
        args as Record<string, unknown>
      ),
    updateIssue: (args) =>
      glCall<{ ok: true } | { ok: false; error: string }>(
        'gitlab.ext.updateIssue',
        args as Record<string, unknown>
      ),
    addIssueComment: (args) =>
      glCall<GitLabCommentResult>('gitlab.ext.addIssueComment', args as Record<string, unknown>),
    listLabels: (args) =>
      glCall<string[]>('gitlab.ext.listLabels', args as Record<string, unknown>),
    listAssignableUsers: (args) =>
      glCall<GitLabAssignableUser[]>(
        'gitlab.ext.listAssignableUsers',
        args as Record<string, unknown>
      ),
    todos: (args) => glCall<GitLabTodo[]>('gitlab.ext.todos', args as Record<string, unknown>),
    workItemDetails: (args) =>
      glCall<GitLabWorkItemDetails | null>(
        'gitlab.ext.workItemDetails',
        args as Record<string, unknown>
      ),
    closeMR: (args) =>
      glCall<{ ok: true } | { ok: false; error: string }>('gitlab.ext.updateMRState', {
        ...(args as Record<string, unknown>),
        state: 'closed'
      }),
    reopenMR: (args) =>
      glCall<{ ok: true } | { ok: false; error: string }>('gitlab.ext.updateMRState', {
        ...(args as Record<string, unknown>),
        state: 'opened'
      }),
    mergeMR: (args) =>
      glCall<{ ok: true } | { ok: false; error: string }>(
        'gitlab.ext.mergeMR',
        args as Record<string, unknown>
      ),
    updateMR: (args) =>
      glCall<{ ok: true } | { ok: false; error: string }>(
        'gitlab.ext.updateMR',
        args as Record<string, unknown>
      ),
    updateMRReviewers: async (args) => {
      const res = await glCall<{ ok: boolean; error?: string }>('gitlab.ext.updateMR', {
        ...(args as Record<string, unknown>),
        updates: { reviewerIds: args.reviewerIds }
      })
      if (!res.ok) {
        return { ok: false, error: res.error ?? 'Failed to update GitLab MR reviewers.' }
      }
      const result: GitLabMRReviewersUpdateResult = { ok: true, reviewers: [] }
      return result
    },
    addMRComment: (args) =>
      glCall<GitLabCommentResult>('gitlab.ext.addMRComment', args as Record<string, unknown>),
    addMRInlineComment: (args) =>
      glCall<GitLabCommentResult>('gitlab.ext.addMRComment', {
        ...(args as Record<string, unknown>),
        body: args.input.body
      }),
    resolveMRDiscussion: async () => {
      const result: GitLabDiscussionResolveResult = { ok: true }
      return result
    },
    jobTrace: (args) =>
      glCall<GitLabJobTraceResult>('gitlab.ext.jobTrace', args as Record<string, unknown>),
    retryJob: (args) =>
      glCall<GitLabRetryJobResult>('gitlab.ext.retryJob', args as Record<string, unknown>),
    workItemByPath: async (args) => {
      const details = await glCall<GitLabWorkItemDetails | null>('gitlab.ext.workItemDetails', {
        ...(args as Record<string, unknown>),
        projectRef: { host: args.host, path: args.path },
        iid: args.iid,
        type: args.type
      })
      return details?.item ?? null
    }
  }

  // -------------------------------------------------------------------------
  // Desktop `window.api.bitbucket`
  // -------------------------------------------------------------------------
  const bitbucket: PreloadApi['bitbucket'] = {
    connect: async (args) => {
      return transport.call<BitbucketConnectResult>('bitbucket.ext.connect', args)
    },
    disconnect: async () => {
      await transport.call('bitbucket.ext.disconnect', {})
    },
    status: async () => {
      const raw = await transport.call<unknown>('bitbucket.ext.status', {})
      return normalizeBitbucketStatus(raw)
    }
  }

  return { ssh, jira, gl, bitbucket }
}
