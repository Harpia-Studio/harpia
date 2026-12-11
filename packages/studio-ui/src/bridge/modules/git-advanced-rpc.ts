import type { HarpiaTransport, WorkspaceRecord } from '@harpia/protocol'
import type { PreloadApi } from '../../preload/api-types'
import type { TuiAgent } from '../../shared/agent-launch/catalog/tui-agent'
import type {
  GitCommitAction,
  GitCommitActionResult
} from '../../shared/git/commands/git-commit-action'
import type { GitMutationInFlight } from '../../shared/git/commands/git-mutation-in-flight'
import type { GitDiffResult } from '../../shared/git/diff/git-diff-compare-types'
import type {
  GitForkSyncBlockedReason,
  GitForkSyncResult
} from '../../shared/git/remotes/git-fork-sync'
import type {
  GitConflictOperation,
  GitFileStatus,
  GitStatusEntry,
  GitStatusResult
} from '../../shared/git/status/git-status-types'
import {
  DEFAULT_COMMIT_MESSAGE_AGENT_ID,
  getCommitMessageAgentCapability,
  listCommitMessageAgentCapabilities,
  type CommitMessageAgentCapability,
  type CommitMessageModelCapability
} from '../../shared/source-control/ai/generation/commit-message-agent-spec'
import type { TextGenerationFailureFields } from '../../shared/text-generation/text-generation-failure-copy'
import type { RuntimeGitLocalBranches } from '../../shared/worktree/catalog/runtime-worktree-contracts'
import type { WorktreeAtRiskLocalFiles } from '../../shared/worktree/removal/at-risk-local-files'
import type {
  ExtendedRpcContext,
  RuntimeRpcResponse
} from '../harpia-runtime-rpc-extended'

export const DESKTOP_API_NAMESPACES = ['git'] as const

const RUNTIME_ID = 'harpia-local-runtime'

export type GitRuntimeClientLike = {
  call: <T = unknown>(
    method: string,
    params?: Record<string, unknown>
  ) => Promise<RuntimeRpcResponse<T>>
}

type AtRiskFileEntry = {
  path: string
  category: 'untracked' | 'modified' | 'ignored'
}

type LocalBaseBranchSyncStatusResponse = {
  baseBranch: string
  hasUpstream: boolean
  upstreamName: string | null
  ahead: number
  behind: number
  state: 'up-to-date' | 'behind' | 'ahead' | 'diverged' | 'no-upstream'
  canUndo: boolean
  previousSha: string | null
  currentSha: string | null
}

type CommitMessageSuccessResponse = {
  success: true
  message: string
  agentLabel?: string
}

type CommitMessageFailureResponse = {
  success: false
  canceled?: boolean
} & TextGenerationFailureFields

type PullRequestFieldsSuccessResponse = {
  success: true
  fields: { base: string; title: string; body: string; draft: boolean }
  agentLabel?: string
  branchChangedByPreparation?: boolean
}

type PullRequestFieldsFailureResponse = {
  success: false
  canceled?: boolean
  branchChangedByPreparation?: boolean
} & TextGenerationFailureFields

type DiscoverCommitMessageModelsResponse =
  | {
      success: true
      capability: CommitMessageAgentCapability
      models: CommitMessageModelCapability[]
      defaultModelId: string
      defaultModel: string
      catalogOrigin: 'probe' | 'spec'
    }
  | { success: false; error: string }

const inFlightMutationsByWorkspace = new Map<string, number>()
const commitGenControllers = new Map<string, AbortController>()
const prGenControllers = new Map<string, AbortController>()
const atRiskScanControllers = new Map<string, AbortController>()

function ok<T>(result: T): RuntimeRpcResponse<T> {
  return {
    id: `harpia-git-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId: RUNTIME_ID }
  }
}

function err(code: string, message: string): RuntimeRpcResponse<never> {
  return {
    id: `harpia-git-err-${Date.now()}`,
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function normalizePathForMatch(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '')
}

function isRpcMethodUnavailable(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return (
    msg.includes('method not found') ||
    msg.includes('method_not_found') ||
    msg.includes('unknown method') ||
    msg.includes('unsupported rpc') ||
    msg.includes('not implemented')
  )
}

async function resolveWorkspaceId(
  p: Record<string, unknown>,
  transport: HarpiaTransport,
  ctx?: Partial<ExtendedRpcContext>
): Promise<string | null> {
  if (ctx?.resolveWorktreeId) {
    const resolved = await ctx.resolveWorktreeId(p)
    if (resolved) return resolved
  }

  const direct =
    nonEmptyString(p.workspaceId) ??
    nonEmptyString(p.worktreeId) ??
    nonEmptyString(p.id)
  if (direct) return direct

  if (typeof p.worktree === 'string' && p.worktree.trim()) {
    return p.worktree.trim()
  }
  const wtObj = asRecord(p.worktree)
  const wtId = nonEmptyString(wtObj.id) ?? nonEmptyString(wtObj.worktreeId)
  if (wtId) return wtId

  const targetPath =
    nonEmptyString(p.worktreePath) ??
    nonEmptyString(p.repoPath) ??
    nonEmptyString(p.path) ??
    nonEmptyString(wtObj.path)
  if (!targetPath) return null

  const normTarget = normalizePathForMatch(targetPath)
  try {
    const raw = await transport.call<WorkspaceRecord[] | { workspaces?: WorkspaceRecord[] }>(
      'workspace.list',
      {}
    )
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.workspaces) ? raw.workspaces : []
    let bestMatch: { id: string; len: number } | null = null
    for (const ws of list) {
      if (!ws?.id || !ws?.path) continue
      const wsPath = normalizePathForMatch(ws.path)
      if (wsPath === normTarget) return ws.id
      if (
        normTarget.startsWith(`${wsPath}/`) &&
        (!bestMatch || wsPath.length > bestMatch.len)
      ) {
        bestMatch = { id: ws.id, len: wsPath.length }
      }
    }
    return bestMatch?.id ?? null
  } catch {
    return null
  }
}

async function withMutationTracking<T>(
  workspaceId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = inFlightMutationsByWorkspace.get(workspaceId) ?? 0
  inFlightMutationsByWorkspace.set(workspaceId, prev + 1)
  try {
    return await fn()
  } finally {
    const current = (inFlightMutationsByWorkspace.get(workspaceId) ?? 1) - 1
    if (current <= 0) {
      inFlightMutationsByWorkspace.delete(workspaceId)
    } else {
      inFlightMutationsByWorkspace.set(workspaceId, current)
    }
  }
}

function normalizeConflictOperation(raw: unknown): GitConflictOperation {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (val === 'merge' || val === 'rebase' || val === 'cherry-pick' || val === 'revert') {
    return val
  }
  return 'unknown'
}

function normalizeCommitActionOutcome(raw: unknown): GitCommitActionResult['outcome'] {
  if (
    raw === 'landed' ||
    raw === 'conflicted' ||
    raw === 'refused' ||
    raw === 'landed-with-warning' ||
    raw === 'empty'
  ) {
    return raw
  }
  return 'landed'
}

function normalizeCommitActionResult(raw: unknown): GitCommitActionResult {
  const rec = asRecord(raw)
  const outcome = normalizeCommitActionOutcome(rec.outcome)
  const commitId = nonEmptyString(rec.commitId) ?? nonEmptyString(rec.commitSha)
  const branch = nonEmptyString(rec.branch)
  const message = nonEmptyString(rec.message) ?? nonEmptyString(rec.output)
  return {
    outcome,
    ...(commitId ? { commitId } : {}),
    ...(branch ? { branch } : {}),
    ...(message ? { message } : {})
  }
}

function normalizeForkSyncBlockedReason(raw: unknown): GitForkSyncBlockedReason | undefined {
  if (
    raw === 'missing-origin' ||
    raw === 'missing-upstream' ||
    raw === 'upstream-mismatch' ||
    raw === 'missing-upstream-default-branch' ||
    raw === 'missing-origin-branch' ||
    raw === 'diverged'
  ) {
    return raw
  }
  return undefined
}

function normalizeForkSyncResult(
  raw: unknown,
  fallbackUpstream = 'upstream'
): GitForkSyncResult {
  const rec = asRecord(raw)
  const rawStatus = rec.status
  const status: GitForkSyncResult['status'] =
    rawStatus === 'synced' || rawStatus === 'blocked' || rawStatus === 'up-to-date'
      ? rawStatus
      : 'up-to-date'
  const reason = normalizeForkSyncBlockedReason(rec.reason)
  const branchName = nonEmptyString(rec.branchName) ?? nonEmptyString(rec.branch)
  return {
    status,
    ...(reason ? { reason } : {}),
    originRemote: nonEmptyString(rec.originRemote) ?? 'origin',
    upstreamRemote: nonEmptyString(rec.upstreamRemote) ?? fallbackUpstream,
    ...(branchName ? { branchName } : {}),
    ahead: Number(rec.ahead ?? 0) || 0,
    behind: Number(rec.behind ?? 0) || 0
  }
}

function buildGitDiffResult(
  originalContent: string,
  modifiedContent: string,
  originalIsBinary: boolean,
  modifiedIsBinary: boolean
): GitDiffResult {
  if (originalIsBinary) {
    return {
      kind: 'binary',
      originalContent,
      modifiedContent,
      originalIsBinary: true,
      modifiedIsBinary
    }
  }
  if (modifiedIsBinary) {
    return {
      kind: 'binary',
      originalContent,
      modifiedContent,
      originalIsBinary: false,
      modifiedIsBinary: true
    }
  }
  return {
    kind: 'text',
    originalContent,
    modifiedContent,
    originalIsBinary: false,
    modifiedIsBinary: false,
    modifiedFromCommit: true
  }
}

function mapSubmoduleStatusToFileStatus(status: string): GitFileStatus {
  switch (status.toLowerCase()) {
    case 'uninitialized':
      return 'added'
    case 'conflict':
    case 'modified':
    default:
      return 'modified'
  }
}

function isDocPath(path: string): boolean {
  const lower = path.toLowerCase()
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.mdx') ||
    lower.startsWith('docs/') ||
    lower.includes('/docs/')
  )
}

function isTestPath(path: string): boolean {
  const lower = path.toLowerCase()
  return (
    lower.includes('.test.') ||
    lower.includes('.spec.') ||
    lower.includes('_test.') ||
    lower.includes('/__tests__/') ||
    lower.startsWith('tests/')
  )
}

function inferScopeFromFilePaths(paths: string[]): string | null {
  if (paths.length === 0) return null
  const counts = new Map<string, number>()
  for (const path of paths) {
    const segs = path.split('/').filter(Boolean)
    let candidate = segs[0] ?? ''
    if (
      (segs[0] === 'crates' || segs[0] === 'packages' || segs[0] === 'apps') &&
      segs[1]
    ) {
      candidate = segs[1]
    } else if (segs[0] === 'src' && segs[1]) {
      candidate = segs[1].split('.')[0] ?? segs[1]
    } else if (segs.length === 1) {
      candidate = (segs[0] ?? '').split('.')[0] ?? ''
    }
    const clean = candidate.replace(/^harpia-/, '').replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase()
    if (clean && clean.length <= 24) {
      counts.set(clean, (counts.get(clean) ?? 0) + 1)
    }
  }
  let best: string | null = null
  let bestCount = 0
  for (const [scope, count] of counts.entries()) {
    if (count > bestCount) {
      best = scope
      bestCount = count
    }
  }
  return best && bestCount * 2 >= paths.length ? best : null
}

function synthesizeCommitMessageFromFiles(
  files: Array<{ path: string; status: string }>,
  diffSnippet: string
): string {
  const paths = files.map((f) => f.path)
  let commitType = 'chore'
  if (paths.every(isDocPath)) {
    commitType = 'docs'
  } else if (paths.every(isTestPath)) {
    commitType = 'test'
  } else {
    const addedCount = files.filter((f) => f.status === 'A' || f.status === 'added' || f.status === 'untracked').length
    const lowerDiff = diffSnippet.toLowerCase()
    const hasFixSignals =
      (lowerDiff.includes('fix') || lowerDiff.includes('guard') || lowerDiff.includes('prevent')) &&
      addedCount === 0
    if (addedCount > 0 && addedCount * 2 >= files.length) {
      commitType = 'feat'
    } else if (hasFixSignals) {
      commitType = 'fix'
    } else {
      commitType = 'feat'
    }
  }

  const scope = inferScopeFromFilePaths(paths)
  const prefix = scope ? `${commitType}(${scope}): ` : `${commitType}: `
  const baseName = (p: string): string => p.split('/').pop() || p
  let target = 'update repository files'
  if (files.length === 1 && files[0]) {
    const verb =
      files[0].status === 'A' || files[0].status === 'added' || files[0].status === 'untracked'
        ? 'add'
        : files[0].status === 'D' || files[0].status === 'deleted'
          ? 'remove'
          : 'update'
    target = `${verb} ${baseName(files[0].path)}`
  } else if (files.length === 2 && files[0] && files[1]) {
    target = `update ${baseName(files[0].path)} and ${baseName(files[1].path)}`
  } else if (files.length > 2 && files[0]) {
    target = `update ${baseName(files[0].path)} and ${files.length - 1} other files`
  }

  const subject = `${prefix}${target}`.slice(0, 72)
  if (files.length <= 1) {
    return subject
  }
  const bullets = files.slice(0, 8).map((f) => `- ${f.path}`)
  if (files.length > 8) {
    bullets.push(`- ...and ${files.length - 8} more files`)
  }
  return `${subject}\n\n${bullets.join('\n')}`
}

async function generateCommitMessageFallback(
  workspaceId: string,
  stagedOnly: boolean,
  transport: HarpiaTransport
): Promise<CommitMessageSuccessResponse | CommitMessageFailureResponse> {
  const statusRaw = await transport
    .call<Record<string, unknown>>('git.status', { workspaceId })
    .catch(() => null)
  const rawFiles = Array.isArray(statusRaw?.files)
    ? (statusRaw.files as Array<Record<string, unknown>>)
    : Array.isArray(statusRaw?.entries)
      ? (statusRaw.entries as Array<Record<string, unknown>>)
      : []

  const staged: Array<{ path: string; status: string }> = []
  const allChanged: Array<{ path: string; status: string }> = []
  for (const item of rawFiles) {
    const path = nonEmptyString(item.path)
    if (!path) continue
    const status = nonEmptyString(item.status) ?? nonEmptyString(item.indexStatus) ?? 'M'
    const isStaged =
      item.staged === true ||
      item.area === 'staged' ||
      (typeof item.indexStatus === 'string' &&
        item.indexStatus !== ' ' &&
        item.indexStatus !== '?' &&
        item.indexStatus !== '.')
    allChanged.push({ path, status })
    if (isStaged) {
      staged.push({ path, status })
    }
  }

  const chosen = staged.length > 0 ? staged : stagedOnly ? [] : allChanged
  if (chosen.length === 0) {
    return {
      success: false,
      error: stagedOnly ? 'No staged changes to summarize.' : 'No changes to summarize.',
      errorCode: 'noStagedChanges'
    }
  }

  const diffRaw = await transport
    .call<Record<string, unknown> | string>('git.diff', {
      workspaceId,
      staged: staged.length > 0
    })
    .catch(() => '')
  const diffText =
    typeof diffRaw === 'string'
      ? diffRaw
      : typeof diffRaw?.diff === 'string'
        ? diffRaw.diff
        : ''

  return {
    success: true,
    message: synthesizeCommitMessageFromFiles(chosen, diffText),
    agentLabel: 'Harpia Diff Analyzer'
  }
}

async function generatePullRequestFieldsFallback(
  workspaceId: string,
  base: string,
  draft: boolean,
  transport: HarpiaTransport
): Promise<PullRequestFieldsSuccessResponse | PullRequestFieldsFailureResponse> {
  const compareRaw = await transport
    .call<{
      summary?: Record<string, unknown>
      entries?: Array<Record<string, unknown>>
    }>('git.branchCompare', {
      workspaceId,
      baseRef: base || 'main',
      headRef: 'HEAD'
    })
    .catch(() => null)

  const entries = Array.isArray(compareRaw?.entries) ? compareRaw.entries : []
  const files = entries
    .map((e) => ({
      path: nonEmptyString(e.path) ?? '',
      status: nonEmptyString(e.status) ?? 'M',
      additions: Number(e.additions ?? e.added ?? 0) || 0,
      deletions: Number(e.deletions ?? e.removed ?? 0) || 0
    }))
    .filter((e) => e.path.length > 0)

  if (files.length === 0) {
    return {
      success: false,
      error: 'No branch changes to summarize.',
      errorCode: 'noBranchChanges'
    }
  }

  const title = synthesizeCommitMessageFromFiles(files, '').split('\n')[0] ?? 'chore: update branch'
  const totalAdd = files.reduce((acc, f) => acc + f.additions, 0)
  const totalDel = files.reduce((acc, f) => acc + f.deletions, 0)
  const fileLines = files
    .slice(0, 12)
    .map((f) => `- \`[${f.status}]\` \`${f.path}\` (+${f.additions} -${f.deletions})`)
  if (files.length > 12) {
    fileLines.push(`- ...and ${files.length - 12} more files`)
  }
  const body = [
    '## Summary',
    `- Updates ${files.length} files (+${totalAdd} / -${totalDel}) against \`${base || 'main'}\`.`,
    '',
    '## Changes',
    ...fileLines
  ].join('\n')

  return {
    success: true,
    fields: {
      base: base || 'main',
      title,
      body,
      draft
    },
    agentLabel: 'Harpia Diff Analyzer'
  }
}

function buildFallbackCommitModelCapability(agentId: string): CommitMessageAgentCapability {
  const known = getCommitMessageAgentCapability(agentId as TuiAgent)
  if (known) return known
  const defaultCap = getCommitMessageAgentCapability(DEFAULT_COMMIT_MESSAGE_AGENT_ID)
  if (defaultCap) return defaultCap
  const listed = listCommitMessageAgentCapabilities('commitMessage')
  if (listed[0]) return listed[0]
  return {
    id: DEFAULT_COMMIT_MESSAGE_AGENT_ID,
    label: 'Harpia Diff Analyzer',
    modelSource: 'static',
    defaultModelId: 'deterministic-analyzer',
    models: [
      {
        id: 'deterministic-analyzer',
        label: 'Harpia Diff Analyzer',
        description: 'Built-in deterministic Conventional Commit diff analyzer',
        isDefault: true
      }
    ]
  }
}

export async function handleGitAdvancedRpc(
  method: string,
  params: unknown,
  transport: HarpiaTransport,
  ctx?: Partial<ExtendedRpcContext>
): Promise<RuntimeRpcResponse<unknown> | null> {
  const p = asRecord(params)

  switch (method) {
    case 'git.abortMerge': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown> | string>('git.abortMerge', { workspaceId })
        )
        const output =
          typeof res === 'string'
            ? res
            : typeof res?.output === 'string'
              ? res.output
              : ''
        return ok({ ok: true, output })
      } catch (e) {
        return err('git_abort_merge_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.completeMerge': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const message = nonEmptyString(p.message)
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.completeMerge', {
            workspaceId,
            ...(message ? { message } : {})
          })
        )
        const rec = asRecord(res)
        return ok({
          success: true,
          commitSha: nonEmptyString(rec.commitSha) ?? '',
          message: nonEmptyString(rec.message) ?? ''
        })
      } catch (e) {
        return ok({
          success: false,
          error: e instanceof Error ? e.message : String(e)
        })
      }
    }

    case 'git.resolveConflict': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const filePath = nonEmptyString(p.filePath) ?? nonEmptyString(p.relativePath) ?? nonEmptyString(p.path)
      const resolution = nonEmptyString(p.resolution)
      if (!workspaceId || !filePath || !resolution) {
        return err('invalid_params', 'workspaceId, filePath, and resolution are required')
      }
      const content = typeof p.content === 'string' ? p.content : undefined
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.resolveConflict', {
            workspaceId,
            filePath,
            resolution,
            ...(content !== undefined ? { content } : {})
          })
        )
        const rec = asRecord(res)
        return ok({
          ok: true,
          filePath: nonEmptyString(rec.filePath) ?? filePath,
          resolution: nonEmptyString(rec.resolution) ?? resolution,
          staged: rec.staged !== false
        })
      } catch (e) {
        return err('git_resolve_conflict_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.cherryPick': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const commitSha =
        nonEmptyString(p.commitSha) ??
        nonEmptyString(p.commitId) ??
        nonEmptyString(p.commitOid) ??
        nonEmptyString(p.sha)
      if (!workspaceId || !commitSha) {
        return err('invalid_params', 'workspaceId and commitSha are required')
      }
      const noCommit = p.noCommit === true
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.cherryPick', {
            workspaceId,
            commitSha,
            noCommit
          })
        )
        return ok(normalizeCommitActionResult(res))
      } catch (e) {
        return err('git_cherry_pick_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.revert': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const commitSha =
        nonEmptyString(p.commitSha) ??
        nonEmptyString(p.commitId) ??
        nonEmptyString(p.commitOid) ??
        nonEmptyString(p.sha)
      if (!workspaceId || !commitSha) {
        return err('invalid_params', 'workspaceId and commitSha are required')
      }
      const noCommit = p.noCommit === true
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.revert', {
            workspaceId,
            commitSha,
            noCommit
          })
        )
        return ok(normalizeCommitActionResult(res))
      } catch (e) {
        return err('git_revert_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.sequencerAbort': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.sequencerAbort', { workspaceId })
        )
        const rec = asRecord(res)
        return ok({
          ok: true,
          operation: nonEmptyString(rec.operation) ?? 'none',
          outcome: nonEmptyString(rec.outcome) ?? 'aborted',
          ...(nonEmptyString(rec.message) ? { message: nonEmptyString(rec.message) } : {})
        })
      } catch (e) {
        return err('git_sequencer_abort_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.sequencerContinue': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.sequencerContinue', { workspaceId })
        )
        return ok(normalizeCommitActionResult(res))
      } catch (e) {
        return err('git_sequencer_continue_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.fastForward': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const pushTarget = asRecord(p.pushTarget)
      const remotePart = nonEmptyString(pushTarget.remote)
      const branchPart = nonEmptyString(pushTarget.branch)
      const targetRef =
        nonEmptyString(p.targetRef) ??
        nonEmptyString(p.ref) ??
        (remotePart && branchPart ? `${remotePart}/${branchPart}` : '@{u}')
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.fastForward', {
            workspaceId,
            targetRef
          })
        )
        const rec = asRecord(res)
        return ok({
          ok: true,
          previousSha: nonEmptyString(rec.previousSha) ?? '',
          currentSha: nonEmptyString(rec.currentSha) ?? '',
          updated: Boolean(rec.updated),
          targetRef: nonEmptyString(rec.targetRef) ?? targetRef,
          output: typeof rec.output === 'string' ? rec.output : ''
        })
      } catch (e) {
        return err('git_fast_forward_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.forkSync': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const upstreamRemote = nonEmptyString(p.upstreamRemote) ?? nonEmptyString(p.remote) ?? 'upstream'
      const branch = nonEmptyString(p.branch) ?? nonEmptyString(p.branchName) ?? ''
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.forkSync', {
            workspaceId,
            upstreamRemote,
            branch
          })
        )
        return ok(normalizeForkSyncResult(res, upstreamRemote))
      } catch (e) {
        return err('git_fork_sync_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.syncLocalBaseBranch': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const baseBranch = nonEmptyString(p.baseBranch) ?? nonEmptyString(p.branch) ?? 'main'
      const remote = nonEmptyString(p.remote)
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.syncLocalBaseBranch', {
            workspaceId,
            baseBranch,
            ...(remote ? { remote } : {})
          })
        )
        await ctx?.refreshWorkspaceIndex?.().catch(() => {})
        const rec = asRecord(res)
        return ok({
          ok: true,
          baseBranch: nonEmptyString(rec.baseBranch) ?? baseBranch,
          remote: nonEmptyString(rec.remote) ?? remote ?? 'origin',
          previousSha: nonEmptyString(rec.previousSha) ?? null,
          currentSha: nonEmptyString(rec.currentSha) ?? '',
          updated: Boolean(rec.updated),
          canUndo: Boolean(rec.canUndo)
        })
      } catch (e) {
        return err('git_sync_local_base_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.undoLocalBaseBranchSync': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const baseBranch = nonEmptyString(p.baseBranch) ?? nonEmptyString(p.branch) ?? 'main'
      try {
        const res = await withMutationTracking(workspaceId, () =>
          transport.call<Record<string, unknown>>('git.undoLocalBaseBranchSync', {
            workspaceId,
            baseBranch
          })
        )
        await ctx?.refreshWorkspaceIndex?.().catch(() => {})
        const rec = asRecord(res)
        return ok({
          ok: true,
          baseBranch: nonEmptyString(rec.baseBranch) ?? baseBranch,
          remote: nonEmptyString(rec.remote) ?? 'origin',
          previousSha: nonEmptyString(rec.previousSha) ?? null,
          currentSha: nonEmptyString(rec.currentSha) ?? '',
          updated: Boolean(rec.updated),
          canUndo: Boolean(rec.canUndo)
        })
      } catch (e) {
        return err('git_undo_local_base_sync_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.localBaseBranchSyncStatus': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const baseBranch = nonEmptyString(p.baseBranch) ?? nonEmptyString(p.branch) ?? ''
      if (!workspaceId) {
        const empty: LocalBaseBranchSyncStatusResponse = {
          baseBranch: baseBranch || 'main',
          hasUpstream: false,
          upstreamName: null,
          ahead: 0,
          behind: 0,
          state: 'no-upstream',
          canUndo: false,
          previousSha: null,
          currentSha: null
        }
        return ok(empty)
      }

      try {
        const res = await transport.call<Record<string, unknown>>(
          'git.localBaseBranchSyncStatus',
          { workspaceId, baseBranch }
        )
        const rec = asRecord(res)
        const rawState = rec.state
        const state: LocalBaseBranchSyncStatusResponse['state'] =
          rawState === 'up-to-date' ||
          rawState === 'behind' ||
          rawState === 'ahead' ||
          rawState === 'diverged' ||
          rawState === 'no-upstream'
            ? rawState
            : 'up-to-date'
        const status: LocalBaseBranchSyncStatusResponse = {
          baseBranch: nonEmptyString(rec.baseBranch) ?? (baseBranch || 'main'),
          hasUpstream: Boolean(rec.hasUpstream),
          upstreamName: nonEmptyString(rec.upstreamName) ?? null,
          ahead: Number(rec.ahead ?? 0) || 0,
          behind: Number(rec.behind ?? 0) || 0,
          state,
          canUndo: Boolean(rec.canUndo),
          previousSha: nonEmptyString(rec.previousSha) ?? null,
          currentSha: nonEmptyString(rec.currentSha) ?? null
        }
        return ok(status)
      } catch (e) {
        if (!isRpcMethodUnavailable(e)) {
          return err('git_base_sync_status_failed', e instanceof Error ? e.message : String(e))
        }
        const up = await transport
          .call<Record<string, unknown> | null>('git.upstreamStatus', { workspaceId })
          .catch(() => null)
        const ahead = Number(up?.ahead ?? 0) || 0
        const behind = Number(up?.behind ?? 0) || 0
        const upstreamName = nonEmptyString(up?.upstream) ?? nonEmptyString(up?.upstreamName) ?? null
        const hasUpstream = Boolean(upstreamName)
        const state: LocalBaseBranchSyncStatusResponse['state'] = !hasUpstream
          ? 'no-upstream'
          : ahead === 0 && behind === 0
            ? 'up-to-date'
            : ahead === 0
              ? 'behind'
              : behind === 0
                ? 'ahead'
                : 'diverged'
        return ok({
          baseBranch: baseBranch || 'main',
          hasUpstream,
          upstreamName,
          ahead,
          behind,
          state,
          canUndo: false,
          previousSha: null,
          currentSha: null
        } satisfies LocalBaseBranchSyncStatusResponse)
      }
    }

    case 'git.conflictOperation': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) return ok('unknown' satisfies GitConflictOperation)
      try {
        const res = await transport.call<unknown>('git.conflictOperation', { workspaceId })
        const rawOp =
          typeof res === 'string'
            ? res
            : nonEmptyString(asRecord(res).operation) ?? nonEmptyString(asRecord(res).conflictOperation)
        return ok(normalizeConflictOperation(rawOp))
      } catch (e) {
        if (isRpcMethodUnavailable(e)) {
          return ok('unknown' satisfies GitConflictOperation)
        }
        return err('git_conflict_operation_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.submoduleStatus': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) {
        return ok({
          entries: [] as GitStatusEntry[],
          conflictOperation: 'unknown' as GitConflictOperation,
          isClean: true,
          submodules: []
        })
      }
      const filterSubmodule = nonEmptyString(p.submodulePath)
      try {
        const [rawSubs, rawOp] = await Promise.all([
          transport
            .call<Array<Record<string, unknown>> | { submodules?: Array<Record<string, unknown>> }>(
              'git.submodules',
              { workspaceId }
            )
            .catch(() => [] as Array<Record<string, unknown>>),
          transport
            .call<unknown>('git.conflictOperation', { workspaceId })
            .catch(() => 'none')
        ])

        const list = Array.isArray(rawSubs)
          ? rawSubs
          : Array.isArray(rawSubs?.submodules)
            ? rawSubs.submodules
            : []

        const filtered = filterSubmodule
          ? list.filter((item) => nonEmptyString(item.path) === filterSubmodule)
          : list

        const entries: GitStatusEntry[] = []
        for (const item of filtered) {
          const subPath = nonEmptyString(item.path)
          if (!subPath) continue
          const rawStatus = nonEmptyString(item.status) ?? 'clean'
          if (rawStatus === 'clean') continue
          entries.push({
            path: subPath,
            status: mapSubmoduleStatusToFileStatus(rawStatus),
            area: p.area === 'staged' ? 'staged' : 'unstaged',
            submoduleRoot: subPath,
            submodule: {
              commitChanged: rawStatus === 'modified' || rawStatus === 'uninitialized',
              trackedChanges: rawStatus === 'modified' || rawStatus === 'conflict',
              untrackedChanges: false
            }
          })
        }

        const opValue =
          typeof rawOp === 'string'
            ? rawOp
            : nonEmptyString(asRecord(rawOp).operation) ?? 'none'
        const conflictOperation = normalizeConflictOperation(opValue)
        const result: GitStatusResult & {
          isClean: boolean
          submodules: Array<Record<string, unknown>>
        } = {
          entries,
          conflictOperation,
          isClean: entries.length === 0,
          submodules: filtered
        }
        return ok(result)
      } catch (e) {
        return err('git_submodule_status_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.branchDiff': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const filePath = nonEmptyString(p.filePath) ?? nonEmptyString(p.relativePath) ?? nonEmptyString(p.path)
      const origPath = nonEmptyString(p.oldPath) ?? filePath

      if (filePath) {
        if (!workspaceId) {
          return ok(buildGitDiffResult('', '', false, false))
        }
        const compare = asRecord(p.compare)
        const origRev =
          nonEmptyString(compare.mergeBase) ??
          nonEmptyString(compare.mergeBaseOid) ??
          nonEmptyString(compare.baseOid) ??
          nonEmptyString(compare.baseRef) ??
          nonEmptyString(p.baseRef) ??
          'HEAD'
        const modRev =
          nonEmptyString(compare.headOid) ??
          nonEmptyString(p.headOid) ??
          nonEmptyString(p.headRef) ??
          'HEAD'
        const [origBlob, modBlob] = await Promise.all([
          transport
            .call<Record<string, unknown>>('git.readBlob', {
              workspaceId,
              relativePath: origPath,
              rev: origRev
            })
            .catch(() => ({ content: '', isBinary: false, exists: false })),
          transport
            .call<Record<string, unknown>>('git.readBlob', {
              workspaceId,
              relativePath: filePath,
              rev: modRev
            })
            .catch(() => ({ content: '', isBinary: false, exists: false }))
        ])
        return ok(
          buildGitDiffResult(
            String(origBlob?.content ?? ''),
            String(modBlob?.content ?? ''),
            Boolean(origBlob?.isBinary),
            Boolean(modBlob?.isBinary)
          )
        )
      }

      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const baseRef = nonEmptyString(p.baseRef) ?? nonEmptyString(asRecord(p.compare).baseRef) ?? 'main'
      const headRef = nonEmptyString(p.headRef) ?? nonEmptyString(asRecord(p.compare).headOid) ?? 'HEAD'
      try {
        const res = await transport.call<Record<string, unknown>>('git.branchDiff', {
          workspaceId,
          baseRef,
          headRef
        })
        return ok(res)
      } catch (e) {
        return err('git_branch_diff_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.commitDiff': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const commitSha =
        nonEmptyString(p.commitOid) ??
        nonEmptyString(p.commitSha) ??
        nonEmptyString(p.commitId) ??
        nonEmptyString(p.sha) ??
        'HEAD'
      const filePath = nonEmptyString(p.filePath) ?? nonEmptyString(p.relativePath) ?? nonEmptyString(p.path)
      const origPath = nonEmptyString(p.oldPath) ?? filePath

      if (filePath) {
        if (!workspaceId) {
          return ok(buildGitDiffResult('', '', false, false))
        }
        const parentRev = nonEmptyString(p.parentOid) ?? `${commitSha}^`
        const [origBlob, modBlob] = await Promise.all([
          transport
            .call<Record<string, unknown>>('git.readBlob', {
              workspaceId,
              relativePath: origPath,
              rev: parentRev
            })
            .catch(() => ({ content: '', isBinary: false, exists: false })),
          transport
            .call<Record<string, unknown>>('git.readBlob', {
              workspaceId,
              relativePath: filePath,
              rev: commitSha
            })
            .catch(() => ({ content: '', isBinary: false, exists: false }))
        ])
        return ok(
          buildGitDiffResult(
            String(origBlob?.content ?? ''),
            String(modBlob?.content ?? ''),
            Boolean(origBlob?.isBinary),
            Boolean(modBlob?.isBinary)
          )
        )
      }

      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await transport.call<Record<string, unknown>>('git.commitDiff', {
          workspaceId,
          commitSha
        })
        return ok(res)
      } catch (e) {
        return err('git_commit_diff_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.localBranches': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) {
        return ok({ branches: [], current: null } satisfies RuntimeGitLocalBranches)
      }
      try {
        const rich = await transport.call<Record<string, unknown>>('git.localBranches', {
          workspaceId
        })
        const rec = asRecord(rich)
        const branches = Array.isArray(rec.branches)
          ? rec.branches.filter((b): b is string => typeof b === 'string' && b.length > 0)
          : []
        const current = nonEmptyString(rec.current) ?? null
        const committedAt =
          rec.committedAt && typeof rec.committedAt === 'object' && !Array.isArray(rec.committedAt)
            ? (rec.committedAt as Record<string, number>)
            : undefined
        const worktreePaths =
          rec.worktreePaths &&
          typeof rec.worktreePaths === 'object' &&
          !Array.isArray(rec.worktreePaths)
            ? (rec.worktreePaths as Record<string, string>)
            : undefined
        return ok({
          current,
          branches,
          ...(committedAt ? { committedAt } : {}),
          ...(worktreePaths ? { worktreePaths } : {})
        } satisfies RuntimeGitLocalBranches)
      } catch (e) {
        if (!isRpcMethodUnavailable(e)) {
          return err('git_local_branches_failed', e instanceof Error ? e.message : String(e))
        }
        const raw = await transport
          .call<
            | Array<Record<string, unknown> | string>
            | { branches?: Array<Record<string, unknown> | string>; current?: string }
          >('git.branch.list', { workspaceId })
          .catch(() => [] as Array<Record<string, unknown> | string>)
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.branches) ? raw.branches : []
        let current: string | null =
          !Array.isArray(raw) && typeof raw?.current === 'string' ? raw.current : null
        const branches: string[] = []
        for (const item of list) {
          if (typeof item === 'string' && item) {
            branches.push(item)
          } else if (item && typeof item === 'object') {
            const name = nonEmptyString(item.name)
            if (name) {
              branches.push(name)
              if (!current && (item.isCurrent === true || item.current === true)) {
                current = name
              }
            }
          }
        }
        return ok({ current, branches } satisfies RuntimeGitLocalBranches)
      }
    }

    case 'git.atRiskLocalFiles': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) {
        return ok({
          count: 0,
          samplePaths: [],
          paths: [],
          complete: true,
          files: [] as AtRiskFileEntry[]
        })
      }
      try {
        const res = await transport.call<Record<string, unknown>>('git.atRiskLocalFiles', {
          workspaceId
        })
        const rec = asRecord(res)
        const rawFiles = Array.isArray(rec.files) ? rec.files : []
        const files: AtRiskFileEntry[] = rawFiles
          .map((item) => {
            const entry = asRecord(item)
            const path = nonEmptyString(entry.path)
            if (!path) return null
            const cat =
              entry.category === 'untracked' ||
              entry.category === 'modified' ||
              entry.category === 'ignored'
                ? entry.category
                : 'modified'
            return { path, category: cat }
          })
          .filter((x): x is AtRiskFileEntry => x !== null)
        const paths = Array.isArray(rec.paths)
          ? rec.paths.filter((s): s is string => typeof s === 'string' && s.length > 0)
          : files.map((f) => f.path)
        const samplePaths = Array.isArray(rec.samplePaths)
          ? rec.samplePaths.filter((s): s is string => typeof s === 'string' && s.length > 0)
          : paths.slice(0, 10)
        const count = typeof rec.count === 'number' ? rec.count : paths.length
        const complete = rec.complete !== false
        const out: WorktreeAtRiskLocalFiles & { files: AtRiskFileEntry[] } = {
          count,
          samplePaths,
          paths,
          complete,
          files
        }
        return ok(out)
      } catch (e) {
        if (!isRpcMethodUnavailable(e)) {
          return err('git_at_risk_files_failed', e instanceof Error ? e.message : String(e))
        }
        return ok({
          count: 0,
          samplePaths: [],
          paths: [],
          complete: true,
          files: [] as AtRiskFileEntry[]
        })
      }
    }

    case 'git.mutationInFlight': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const inFlight = workspaceId
        ? (inFlightMutationsByWorkspace.get(workspaceId) ?? 0) > 0
        : false
      return ok({ inFlight } satisfies GitMutationInFlight)
    }

    case 'git.remoteCommitUrl': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const sha = nonEmptyString(p.sha) ?? nonEmptyString(p.commitSha) ?? nonEmptyString(p.commitOid)
      if (!workspaceId || !sha) return ok(null)
      try {
        const res = await transport.call<Record<string, unknown>>('git.remoteUrls', {
          workspaceId,
          shaOrPath: sha
        })
        const url = nonEmptyString(asRecord(res).remoteCommitUrl)
        if (url) return ok(url)
      } catch (e) {
        if (!isRpcMethodUnavailable(e)) {
          // Fall through to hostedReview lookup if remoteUrls failed for non-fatal reasons.
        }
      }
      const review = await transport
        .call<{ webUrl?: string; provider?: string } | null>('git.hostedReview', {
          id: workspaceId
        })
        .catch(() => null)
      if (!review?.webUrl) return ok(null)
      const base = review.webUrl.replace(/\/+$/, '')
      const url =
        review.provider === 'gitlab'
          ? `${base}/-/commit/${sha}`
          : review.provider === 'bitbucket'
            ? `${base}/commits/${sha}`
            : `${base}/commit/${sha}`
      return ok(url)
    }

    case 'git.remoteFileUrl': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const relativePath = (
        nonEmptyString(p.relativePath) ??
        nonEmptyString(p.filePath) ??
        ''
      ).replace(/^\/+/, '')
      if (!workspaceId || !relativePath) return ok(null)
      const line = typeof p.line === 'number' && p.line > 0 ? p.line : undefined
      const endLine = typeof p.endLine === 'number' && p.endLine > 0 ? p.endLine : undefined
      try {
        const res = await transport.call<Record<string, unknown>>('git.remoteUrls', {
          workspaceId,
          shaOrPath: relativePath,
          ...(line ? { line } : {}),
          ...(endLine ? { endLine } : {})
        })
        const url = nonEmptyString(asRecord(res).remoteFileUrl)
        if (url) return ok(url)
      } catch {
        // Fall through to hostedReview lookup.
      }
      const review = await transport
        .call<{ webUrl?: string; branch?: string; provider?: string } | null>('git.hostedReview', {
          id: workspaceId
        })
        .catch(() => null)
      if (!review?.webUrl) return ok(null)
      const base = review.webUrl.replace(/\/+$/, '')
      const branch = review.branch || 'HEAD'
      if (review.provider === 'bitbucket') {
        const anchor = line
          ? endLine && endLine !== line
            ? `#lines-${line}:${endLine}`
            : `#lines-${line}`
          : ''
        return ok(`${base}/src/${branch}/${relativePath}${anchor}`)
      }
      if (review.provider === 'gitlab') {
        const anchor = line
          ? endLine && endLine !== line
            ? `#L${line}-${endLine}`
            : `#L${line}`
          : ''
        return ok(`${base}/-/blob/${branch}/${relativePath}${anchor}`)
      }
      const anchor = line
        ? endLine && endLine !== line
          ? `#L${line}-L${endLine}`
          : `#L${line}`
        : ''
      return ok(`${base}/blob/${branch}/${relativePath}${anchor}`)
    }

    case 'git.discoverCommitMessageModels': {
      const requestedAgentId = nonEmptyString(p.agentId) ?? DEFAULT_COMMIT_MESSAGE_AGENT_ID
      const capability = buildFallbackCommitModelCapability(requestedAgentId)
      const response: DiscoverCommitMessageModelsResponse = {
        success: true,
        capability,
        models: capability.models,
        defaultModelId: capability.defaultModelId,
        defaultModel: capability.defaultModelId,
        catalogOrigin: 'spec'
      }
      return ok(response)
    }

    case 'git.generateCommitMessage': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (!workspaceId) {
        return ok({
          success: false,
          error: 'Workspace not found.',
          errorCode: 'stagedChangesReadFailed'
        } satisfies CommitMessageFailureResponse)
      }
      const cancelKey = nonEmptyString(p.worktreePath) ?? workspaceId
      commitGenControllers.get(cancelKey)?.abort()
      const controller = new AbortController()
      commitGenControllers.set(cancelKey, controller)
      const stagedOnly = p.stagedOnly !== false

      try {
        let result: CommitMessageSuccessResponse | CommitMessageFailureResponse
        try {
          const rustRes = await transport.call<Record<string, unknown>>(
            'git.generateCommitMessage',
            { workspaceId, stagedOnly }
          )
          const msg = nonEmptyString(asRecord(rustRes).message)
          if (msg) {
            result = {
              success: true,
              message: msg,
              agentLabel:
                nonEmptyString(asRecord(rustRes).source) === 'deterministic-analyzer'
                  ? 'Harpia Diff Analyzer'
                  : nonEmptyString(asRecord(rustRes).agentLabel) ?? 'Harpia Diff Analyzer'
            }
          } else {
            result = await generateCommitMessageFallback(workspaceId, stagedOnly, transport)
          }
        } catch (e) {
          if (isRpcMethodUnavailable(e)) {
            result = await generateCommitMessageFallback(workspaceId, stagedOnly, transport)
          } else {
            const detail = e instanceof Error ? e.message : String(e)
            const lower = detail.toLowerCase()
            result = {
              success: false,
              error: detail,
              errorCode: lower.includes('no staged') ? 'noStagedChanges' : 'stagedChangesReadFailed'
            }
          }
        }

        if (controller.signal.aborted) {
          return ok({
            success: false,
            canceled: true,
            error: 'Commit message generation canceled.'
          } satisfies CommitMessageFailureResponse)
        }
        return ok(result)
      } finally {
        if (commitGenControllers.get(cancelKey) === controller) {
          commitGenControllers.delete(cancelKey)
        }
      }
    }

    case 'git.cancelGenerateCommitMessage': {
      const worktreePath = nonEmptyString(p.worktreePath)
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (worktreePath) {
        commitGenControllers.get(worktreePath)?.abort()
        commitGenControllers.delete(worktreePath)
      }
      if (workspaceId) {
        commitGenControllers.get(workspaceId)?.abort()
        commitGenControllers.delete(workspaceId)
      }
      return ok({ ok: true, canceled: true })
    }

    case 'git.generatePullRequestFields': {
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      const baseBranch = nonEmptyString(p.base) ?? nonEmptyString(p.baseBranch) ?? 'main'
      const draft = p.draft === true
      if (!workspaceId) {
        return ok({
          success: false,
          error: 'Workspace not found.',
          errorCode: 'noBranchChanges'
        } satisfies PullRequestFieldsFailureResponse)
      }
      const cancelKey = nonEmptyString(p.worktreePath) ?? workspaceId
      prGenControllers.get(cancelKey)?.abort()
      const controller = new AbortController()
      prGenControllers.set(cancelKey, controller)

      try {
        let result: PullRequestFieldsSuccessResponse | PullRequestFieldsFailureResponse
        try {
          const rustRes = await transport.call<Record<string, unknown>>(
            'git.generatePullRequestFields',
            { workspaceId, baseBranch }
          )
          const rec = asRecord(rustRes)
          const title = nonEmptyString(rec.title)
          const body = typeof rec.body === 'string' ? rec.body : ''
          if (title) {
            result = {
              success: true,
              fields: {
                base: nonEmptyString(rec.base) ?? baseBranch,
                title,
                body,
                draft: typeof rec.draft === 'boolean' ? rec.draft : draft
              },
              agentLabel: 'Harpia Diff Analyzer'
            }
          } else {
            result = await generatePullRequestFieldsFallback(
              workspaceId,
              baseBranch,
              draft,
              transport
            )
          }
        } catch (e) {
          if (isRpcMethodUnavailable(e)) {
            result = await generatePullRequestFieldsFallback(
              workspaceId,
              baseBranch,
              draft,
              transport
            )
          } else {
            const detail = e instanceof Error ? e.message : String(e)
            result = {
              success: false,
              error: detail,
              errorCode: 'noBranchChanges'
            }
          }
        }

        if (controller.signal.aborted) {
          return ok({
            success: false,
            canceled: true,
            error: 'Pull request generation canceled.'
          } satisfies PullRequestFieldsFailureResponse)
        }
        return ok(result)
      } finally {
        if (prGenControllers.get(cancelKey) === controller) {
          prGenControllers.delete(cancelKey)
        }
      }
    }

    case 'git.cancelGeneratePullRequestFields': {
      const worktreePath = nonEmptyString(p.worktreePath)
      const workspaceId = await resolveWorkspaceId(p, transport, ctx)
      if (worktreePath) {
        prGenControllers.get(worktreePath)?.abort()
        prGenControllers.delete(worktreePath)
      }
      if (workspaceId) {
        prGenControllers.get(workspaceId)?.abort()
        prGenControllers.delete(workspaceId)
      }
      return ok({ ok: true, canceled: true })
    }

    default:
      return null
  }
}

async function callAdvancedOrRuntime<T>(
  method: string,
  params: Record<string, unknown>,
  transport: HarpiaTransport,
  runtimeClient: GitRuntimeClientLike
): Promise<T> {
  const direct = await handleGitAdvancedRpc(method, params, transport)
  if (direct !== null) {
    if (!direct.ok) {
      throw new Error(direct.error.message)
    }
    return direct.result as T
  }
  const res = await runtimeClient.call<T>(method, params)
  if (!res.ok) {
    throw new Error(res.error.message)
  }
  return res.result
}

export function createDesktopGitOverrides(
  transport: HarpiaTransport,
  runtimeClient: GitRuntimeClientLike
): Partial<PreloadApi['git']> {
  return {
    abortMerge: async (args) => {
      await callAdvancedOrRuntime('git.abortMerge', args, transport, runtimeClient)
    },

    completeMerge: async (args) => {
      return callAdvancedOrRuntime<{ success: boolean; error?: string }>(
        'git.completeMerge',
        args,
        transport,
        runtimeClient
      )
    },

    resolveConflict: async (args) => {
      await callAdvancedOrRuntime('git.resolveConflict', args, transport, runtimeClient)
    },

    cherryPick: async (args) => {
      return callAdvancedOrRuntime<GitCommitActionResult>(
        'git.cherryPick',
        args,
        transport,
        runtimeClient
      )
    },

    revert: async (args) => {
      return callAdvancedOrRuntime<GitCommitActionResult>(
        'git.revert',
        args,
        transport,
        runtimeClient
      )
    },

    sequencerAbort: async (args) => {
      await callAdvancedOrRuntime('git.sequencerAbort', args, transport, runtimeClient)
    },

    sequencerContinue: async (args: {
      worktreePath: string
      operation: GitCommitAction
      connectionId?: string
    }) => {
      return callAdvancedOrRuntime<GitCommitActionResult>(
        'git.sequencerContinue',
        args,
        transport,
        runtimeClient
      )
    },

    fastForward: async (args) => {
      await callAdvancedOrRuntime('git.fastForward', args, transport, runtimeClient)
    },

    syncFork: async (args) => {
      return callAdvancedOrRuntime<GitForkSyncResult>(
        'git.forkSync',
        args,
        transport,
        runtimeClient
      )
    },

    conflictOperation: async (args) => {
      return callAdvancedOrRuntime<GitConflictOperation>(
        'git.conflictOperation',
        args,
        transport,
        runtimeClient
      )
    },

    submoduleStatus: async (args) => {
      return callAdvancedOrRuntime<GitStatusResult>(
        'git.submoduleStatus',
        args,
        transport,
        runtimeClient
      )
    },

    branchDiff: async (args) => {
      return callAdvancedOrRuntime<GitDiffResult>(
        'git.branchDiff',
        args,
        transport,
        runtimeClient
      )
    },

    commitDiff: async (args) => {
      return callAdvancedOrRuntime<GitDiffResult>(
        'git.commitDiff',
        args,
        transport,
        runtimeClient
      )
    },

    atRiskLocalFiles: async (args) => {
      const token = nonEmptyString(args.requestToken)
      let controller: AbortController | null = null
      if (token) {
        atRiskScanControllers.get(token)?.abort()
        controller = new AbortController()
        atRiskScanControllers.set(token, controller)
      }
      try {
        const res = await callAdvancedOrRuntime<WorktreeAtRiskLocalFiles>(
          'git.atRiskLocalFiles',
          args,
          transport,
          runtimeClient
        )
        if (controller?.signal.aborted) {
          return { count: 0, samplePaths: [], paths: [], complete: false }
        }
        return res
      } finally {
        if (token && atRiskScanControllers.get(token) === controller) {
          atRiskScanControllers.delete(token)
        }
      }
    },

    cancelAtRiskLocalFiles: async ({ requestToken }) => {
      atRiskScanControllers.get(requestToken)?.abort()
      atRiskScanControllers.delete(requestToken)
    },

    mutationInFlight: async (args) => {
      return callAdvancedOrRuntime<GitMutationInFlight>(
        'git.mutationInFlight',
        args,
        transport,
        runtimeClient
      )
    },

    remoteCommitUrl: async (args) => {
      return callAdvancedOrRuntime<string | null>(
        'git.remoteCommitUrl',
        args,
        transport,
        runtimeClient
      )
    },

    remoteFileUrl: async (args) => {
      return callAdvancedOrRuntime<string | null>(
        'git.remoteFileUrl',
        args,
        transport,
        runtimeClient
      )
    },

    discoverCommitMessageModels: async (args) => {
      const res = await callAdvancedOrRuntime<DiscoverCommitMessageModelsResponse>(
        'git.discoverCommitMessageModels',
        args,
        transport,
        runtimeClient
      )
      if (!res.success) return res
      return {
        success: true,
        capability: res.capability,
        models: res.models,
        defaultModelId: res.defaultModelId,
        catalogOrigin: res.catalogOrigin
      }
    },

    generateCommitMessage: async (args) => {
      return callAdvancedOrRuntime<CommitMessageSuccessResponse | CommitMessageFailureResponse>(
        'git.generateCommitMessage',
        args,
        transport,
        runtimeClient
      )
    },

    cancelGenerateCommitMessage: async (args) => {
      await callAdvancedOrRuntime('git.cancelGenerateCommitMessage', args, transport, runtimeClient)
    },

    generatePullRequestFields: async (args) => {
      return callAdvancedOrRuntime<
        PullRequestFieldsSuccessResponse | PullRequestFieldsFailureResponse
      >('git.generatePullRequestFields', args, transport, runtimeClient)
    },

    cancelGeneratePullRequestFields: async (args) => {
      await callAdvancedOrRuntime(
        'git.cancelGeneratePullRequestFields',
        args,
        transport,
        runtimeClient
      )
    }
  }
}
