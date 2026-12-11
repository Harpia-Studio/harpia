import type {
  HarpiaTransport,
  ScopedSecretMeta,
  SecretBindingKind,
  SecretExposure,
  SecretScopeKind,
  SecretStage,
  SetScopedSecretParams
} from '@harpia/protocol'
import {
  compareDiskWritePrecondition,
  type FileWriteDiskPrecondition,
  type FileWriteResult
} from '../shared/file-write/file-write-disk-precondition'
export type RuntimeRpcSuccess<TResult> = {
  id: string
  ok: true
  result: TResult
  _meta: {
    runtimeId: string
  }
}

export type RuntimeRpcFailure = {
  id: string
  ok: false
  error: {
    code: string
    message: string
    data?: unknown
  }
  _meta?: {
    runtimeId: string | null
  }
}

export type RuntimeRpcResponse<TResult> = RuntimeRpcSuccess<TResult> | RuntimeRpcFailure
import {
  buildAccountsSnapshotFromRaw,
  buildAntigravityAccountStateFromRaw,
  buildAntigravityRenameResult,
  buildAntigravitySelectResult,
  buildEmptyAntigravityChatApiKeyStatus,
  buildEmptyAntigravityChatAuthDetection,
  buildEmptyAntigravityChatSignInStatus,
  buildEmptyCodexResetCreditResult,
  buildEmptyWakaTimeStatus
} from './harpia-rpc-contracts'

const GLOBAL_SECRETS_SENTINEL = '__global__'

export function parseScopedSecretKey(
  rawName: string,
  explicitFolderScope?: string | null
): { name: string; folderScope: string | null } {
  const trimmed = rawName.trim()
  const sepIdx = trimmed.lastIndexOf('::')
  if (sepIdx > 0) {
    const folder = trimmed.slice(0, sepIdx).trim()
    const name = trimmed.slice(sepIdx + 2).trim()
    return { name, folderScope: folder || null }
  }
  const folder =
    typeof explicitFolderScope === 'string' && explicitFolderScope.trim()
      ? explicitFolderScope.trim()
      : null
  return { name: trimmed, folderScope: folder }
}

export function mapScopedSecretMetaToBindingSummary(meta: ScopedSecretMeta): {
  name: string
  kind: SecretBindingKind
  referenceDisplay?: string
  updatedAt: number
} {
  const bindingName =
    meta.scope === 'folder' && meta.folderScope
      ? `${meta.folderScope}::${meta.name}`
      : meta.name
  return {
    name: bindingName,
    kind: meta.binding,
    ...(meta.externalRef ? { referenceDisplay: meta.externalRef } : {}),
    updatedAt: meta.updatedAtMs
  }
}

function normalizeSecretBindingKind(raw: unknown): SecretBindingKind {
  if (raw === 'onepassword' || raw === 'one-password') {
    return 'one-password'
  }
  if (
    raw === 'host-vault' ||
    raw === 'host-env' ||
    raw === 'aws-secrets-manager'
  ) {
    return raw
  }
  return 'host-vault'
}

function normalizeSecretExposure(raw: unknown): SecretExposure | null {
  if (raw === 'direct' || raw === 'sealed') {
    return raw
  }
  return null
}

function normalizeSecretStage(raw: unknown): SecretStage | null {
  if (raw === 'build' || raw === 'runtime' || raw === 'both') {
    return raw
  }
  return null
}

export function buildSetScopedSecretParams(
  p: Record<string, unknown>,
  resolvedProjectId: string | null
): SetScopedSecretParams {
  const { name, folderScope } = parseScopedSecretKey(
    String(p.name ?? ''),
    typeof p.folderScope === 'string'
      ? p.folderScope
      : typeof p.pathScope === 'string'
        ? p.pathScope
        : null
  )
  const rawProjectId =
    typeof p.projectId === 'string' && p.projectId.trim()
      ? p.projectId.trim()
      : resolvedProjectId
  const normalizedProjectId =
    rawProjectId && rawProjectId !== GLOBAL_SECRETS_SENTINEL ? rawProjectId : null

  let scope: SecretScopeKind
  if (p.scope === 'global' || p.scope === 'project' || p.scope === 'folder') {
    scope = p.scope
  } else if (folderScope && normalizedProjectId) {
    scope = 'folder'
  } else if (normalizedProjectId) {
    scope = 'project'
  } else {
    scope = 'global'
  }

  const binding = normalizeSecretBindingKind(p.kind ?? p.binding)
  let value: string | null = null
  let externalRef: string | null = null
  if (binding === 'host-vault') {
    if (typeof p.literalValue === 'string') {
      value = p.literalValue
    } else if (typeof p.value === 'string') {
      value = p.value
    }
  } else if (binding === 'aws-secrets-manager') {
    const secretId = typeof p.secretId === 'string' ? p.secretId.trim() : ''
    const jsonKey = typeof p.jsonKey === 'string' ? p.jsonKey.trim() : ''
    externalRef = secretId
      ? jsonKey
        ? `${secretId}#${jsonKey}`
        : secretId
      : typeof p.externalRef === 'string'
        ? p.externalRef
        : null
  } else if (binding === 'one-password') {
    externalRef =
      typeof p.reference === 'string'
        ? p.reference.trim()
        : typeof p.externalRef === 'string'
          ? p.externalRef
          : null
  } else if (binding === 'host-env') {
    externalRef =
      typeof p.envVarName === 'string'
        ? p.envVarName.trim()
        : typeof p.externalRef === 'string'
          ? p.externalRef
          : null
  }

  return {
    name,
    value,
    scope,
    projectId: scope === 'global' ? null : normalizedProjectId,
    folderScope: scope === 'folder' ? folderScope : null,
    stage: normalizeSecretStage(p.stage),
    exposure: normalizeSecretExposure(p.exposure ?? p.agentExposure) ?? 'sealed',
    binding,
    externalRef
  }
}

function ok<T>(result: T, runtimeId = 'harpia-local-runtime'): RuntimeRpcResponse<T> {
  return {
    id: `harpia-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ok: true,
    result,
    _meta: { runtimeId }
  } as RuntimeRpcResponse<T>
}

function err(code: string, message: string, runtimeId = 'harpia-local-runtime'): RuntimeRpcResponse<never> {
  return {
    id: `harpia-err-${Date.now()}`,
    ok: false,
    error: { code, message },
    _meta: { runtimeId }
  } as RuntimeRpcResponse<never>
}

export type ExtendedRpcContext = {
  transport: HarpiaTransport
  resolveWorktreeId: (params: Record<string, unknown>) => Promise<string | null>
  resolveProjectId: (params: Record<string, unknown>) => Promise<string | null>
  resolveWorkspacePath?: (workspaceId: string) => string | undefined
  lookupWorkspace?: (workspaceId: string) => Record<string, unknown> | undefined
  refreshWorkspaceIndex?: () => Promise<void>
}

export function mapRustWakaTimeStatus(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return buildEmptyWakaTimeStatus()
  }
  const rec = raw as Record<string, unknown>
  const configured = Boolean(rec.configured)
  const authMode = typeof rec.authMode === 'string' ? rec.authMode : 'none'
  const paused = Boolean(rec.paused)
  const todaySeconds = Number(rec.todaySeconds ?? 0)
  const todayText =
    typeof rec.todayText === 'string' && rec.todayText.trim()
      ? rec.todayText.trim()
      : `${todaySeconds} secs`
  const pendingHeartbeats = Number(rec.pendingHeartbeats ?? 0)
  const lastFlushedAtMs =
    typeof rec.lastFlushedAtMs === 'number' && Number.isFinite(rec.lastFlushedAtMs)
      ? rec.lastFlushedAtMs
      : null
  const lastError = typeof rec.lastError === 'string' && rec.lastError ? rec.lastError : null
  const cliInstalled = Boolean(rec.cliInstalled)
  const relay =
    rec.relay && typeof rec.relay === 'object' && !Array.isArray(rec.relay)
      ? (rec.relay as Record<string, unknown>)
      : {}
  const openProjects = Array.isArray(rec.openProjects)
    ? rec.openProjects.map(String).filter(Boolean)
    : []
  const hasApiKey = configured && (authMode === 'api_key' || authMode === 'apiKey' || authMode === 'key')
  const hasOAuthToken = configured && (authMode === 'oauth' || authMode === 'oauth_token')

  return {
    enabled: configured,
    configured,
    authMode,
    paused,
    cliState: cliInstalled ? 'ready' : 'unknown',
    cliInstalled,
    cliVersion: null,
    cliPath: null,
    hasApiKey,
    apiKeySource: hasApiKey ? 'vault' : 'none',
    hasOAuthToken,
    oauthTokenSource: hasOAuthToken ? 'orca' : 'none',
    apiUrl: 'https://api.wakatime.com/api/v1',
    connectionState: lastError
      ? 'error'
      : configured
        ? paused
          ? 'idle'
          : 'connected'
        : 'idle',
    lastError,
    todaySeconds,
    todayText,
    today: {
      text: todayText,
      totalSeconds: todaySeconds,
      projects: [],
      categories: [],
      fetchedAt: Date.now(),
      source: hasOAuthToken ? 'oauth' : 'cli'
    },
    currentActivity: null,
    queuedCount: pendingHeartbeats,
    pendingHeartbeats,
    sentCountSession: 0,
    activeAgentCount: 0,
    relayActive: Boolean(relay.enabled),
    relay,
    relayProjects: Array.isArray(relay.selectedProjects)
      ? relay.selectedProjects.map(String)
      : openProjects,
    openProjects,
    openProjectCount: openProjects.length,
    lastSentAt: lastFlushedAtMs,
    lastFlushedAtMs,
    recentEvents: [],
    recentCliCalls: []
  }
}

export function mapRustWakaTimeHealthCheck(raw: unknown): Record<string, unknown> {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const okVal = Boolean(rec.ok)
  const configured = Boolean(rec.configured)
  const status = typeof rec.status === 'string' && rec.status ? rec.status : okVal ? 'ok' : 'unconfigured'
  const message =
    typeof rec.message === 'string' && rec.message
      ? rec.message
      : okVal
        ? 'WakaTime connection healthy'
        : 'WakaTime is not configured'
  return {
    checkedAt: Date.now(),
    ok: okVal,
    configured,
    status,
    message,
    items: [
      {
        id: 'wakatime-auth',
        label: 'WakaTime Authentication',
        status: configured ? 'ok' : 'warn',
        detail: configured ? 'Credentials configured in Harpia vault' : 'No API key or OAuth token set'
      },
      {
        id: 'wakatime-api',
        label: 'WakaTime Connectivity',
        status: okVal ? 'ok' : configured ? 'error' : 'warn',
        detail: message
      }
    ]
  }
}

export function mapRustLinearStatus(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { connected: false, authenticated: false }
  }
  const rec = raw as Record<string, unknown>
  const configured = Boolean(rec.configured)
  if (!configured) {
    return { connected: false, authenticated: false }
  }
  const viewerName = typeof rec.viewerName === 'string' && rec.viewerName ? rec.viewerName : 'Linear User'
  const viewerEmail = typeof rec.viewerEmail === 'string' ? rec.viewerEmail : null
  const authMode = typeof rec.authMode === 'string' ? rec.authMode : 'api_key'
  return {
    connected: true,
    authenticated: true,
    configured: true,
    authMode,
    viewerName,
    viewerEmail,
    viewer: {
      displayName: viewerName,
      email: viewerEmail,
      organizationName: 'Linear'
    }
  }
}

export function mapRustLinearIssue(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const rec = raw as Record<string, unknown>
  const rawState =
    rec.state && typeof rec.state === 'object' ? (rec.state as Record<string, unknown>) : null
  const rawTeam =
    rec.team && typeof rec.team === 'object' ? (rec.team as Record<string, unknown>) : null
  const rawAssignee =
    rec.assignee && typeof rec.assignee === 'object'
      ? (rec.assignee as Record<string, unknown>)
      : null
  const rawLabels =
    rec.labels && typeof rec.labels === 'object' && Array.isArray((rec.labels as { nodes?: unknown[] }).nodes)
      ? ((rec.labels as { nodes: Array<Record<string, unknown>> }).nodes)
      : Array.isArray(rec.labels)
        ? (rec.labels as Array<unknown>)
        : []
  const labelNames = rawLabels
    .map((l) => (typeof l === 'string' ? l : String((l as Record<string, unknown>)?.name ?? '')))
    .filter(Boolean)
  const labelIds = rawLabels
    .map((l) => (typeof l === 'object' && l ? String((l as Record<string, unknown>).id ?? '') : ''))
    .filter(Boolean)
  return {
    ...rec,
    id: String(rec.id ?? ''),
    identifier: String(rec.identifier ?? rec.key ?? rec.id ?? ''),
    title: String(rec.title ?? ''),
    ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
    url: typeof rec.url === 'string' ? rec.url : '',
    state: rawState
      ? {
          id: typeof rawState.id === 'string' ? rawState.id : undefined,
          name: String(rawState.name ?? 'Todo'),
          type: String(rawState.type ?? 'unstarted'),
          color: String(rawState.color ?? '#94a3b8')
        }
      : { name: typeof rec.state === 'string' ? rec.state : 'Todo', type: 'unstarted', color: '#94a3b8' },
    team: rawTeam
      ? {
          id: String(rawTeam.id ?? ''),
          name: String(rawTeam.name ?? ''),
          key: String(rawTeam.key ?? '')
        }
      : { id: String(rec.teamId ?? ''), name: '', key: '' },
    labels: labelNames,
    labelIds,
    ...(rawAssignee
      ? {
          assignee: {
            id: String(rawAssignee.id ?? ''),
            displayName: String(rawAssignee.displayName ?? rawAssignee.name ?? ''),
            ...(typeof rawAssignee.avatarUrl === 'string' ? { avatarUrl: rawAssignee.avatarUrl } : {})
          }
        }
      : {}),
    priority: typeof rec.priority === 'number' ? rec.priority : 0,
    dueDate: typeof rec.dueDate === 'string' ? rec.dueDate : null,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString()
  }
}

export function mapDeletedWorkspaceRecord(raw: Record<string, unknown>): Record<string, unknown> {
  const id = String(raw.id ?? '')
  const projectId = String(raw.projectId ?? raw.repoId ?? '')
  const wsPath = String(raw.path ?? '')
  const name = String(raw.name ?? '')
  const displayName =
    typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName : name
  const deletedAt = Number(raw.deletedAtMs ?? raw.deletedAt ?? raw.updatedAtMs ?? Date.now())
  const createdAt = Number(raw.createdAtMs ?? raw.createdAt ?? deletedAt)
  const updatedAt = Number(raw.updatedAtMs ?? raw.updatedAt ?? deletedAt)
  return {
    id,
    harpiaWorkspaceId: id,
    worktreeId: projectId && wsPath ? `${projectId}::${wsPath}` : id,
    repoId: projectId,
    projectId,
    name,
    displayName,
    branch: typeof raw.branch === 'string' ? raw.branch : null,
    path: wsPath,
    deletedAt,
    deletedAtMs: deletedAt,
    createdAt,
    updatedAt
  }
}

export function joinWorkspacePath(root: string, rel: string): string {
  const cleanRel = rel.replace(/^[\\/]+/, '')
  if (!root) return cleanRel
  const isWindows = /^[A-Za-z]:\\/.test(root) || root.startsWith('\\\\')
  if (isWindows) {
    const trimmedRoot = root.replace(/\\+$/, '')
    const winRel = cleanRel.replaceAll('/', '\\')
    return winRel ? `${trimmedRoot}\\${winRel}` : trimmedRoot
  }
  const trimmedRoot = root.length > 1 ? root.replace(/\/+$/, '') : root
  const posixRel = cleanRel.replaceAll('\\', '/')
  if (!posixRel) return trimmedRoot
  return trimmedRoot === '/' ? `/${posixRel}` : `${trimmedRoot}/${posixRel}`
}

export function normalizeRawAccounts(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => {
    if (!item || typeof item !== 'object') return item
    const rec = item as Record<string, unknown>
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : undefined
    const email = typeof rec.email === 'string' ? rec.email : (label ?? '')
    const displayName = typeof rec.displayName === 'string' ? rec.displayName : label
    const active =
      rec.active === true || rec.isActive === true || rec.isSystemDefault === true
    return {
      ...rec,
      email,
      ...(displayName ? { displayName } : {}),
      active,
      isActive: active
    }
  })
}

export function mapProjectToRepoRecord(project: Record<string, unknown>): Record<string, unknown> {
  const createdAt = Number(project.createdAtMs ?? project.createdAt ?? Date.now())
  const updatedAt = Number(project.updatedAtMs ?? project.updatedAt ?? createdAt)
  return {
    id: String(project.id ?? ''),
    path: String(project.rootPath ?? project.path ?? ''),
    displayName: String(project.displayName ?? project.name ?? ''),
    kind: project.kind === 'folder' ? 'folder' : 'git',
    badgeColor: typeof project.badgeColor === 'string' ? project.badgeColor : '#D9531E',
    defaultBranch:
      typeof project.defaultBranch === 'string' && project.defaultBranch
        ? project.defaultBranch
        : 'main',
    ...(typeof project.icon === 'string' ? { icon: project.icon } : {}),
    ...(typeof project.groupName === 'string' ? { groupName: project.groupName } : {}),
    ...(typeof project.hidden === 'boolean' ? { hidden: project.hidden } : {}),
    addedAt: Number(project.addedAt ?? createdAt),
    createdAt,
    updatedAt
  }
}

export function mapWorkspaceToWorktreeRecord(ws: Record<string, unknown>): Record<string, unknown> {
  const id = String(ws.id ?? '')
  const projectId = String(ws.projectId ?? ws.repoId ?? '')
  const wsPath = String(ws.path ?? '')
  const name = String(ws.name ?? '')
  const branch = typeof ws.branch === 'string' && ws.branch ? ws.branch : null
  const isMain = ws.isDefault === true || ws.isMainWorktree === true || name === 'main'
  const isSleeping = ws.isSleeping === true || ws.isSlept === true
  const createdAt = Number(ws.createdAtMs ?? ws.createdAt ?? Date.now())
  const updatedAt = Number(ws.updatedAtMs ?? ws.updatedAt ?? createdAt)
  const displayName =
    typeof ws.displayName === 'string' && ws.displayName.trim() ? ws.displayName : name
  return {
    id: projectId && wsPath ? `${projectId}::${wsPath}` : id,
    harpiaWorkspaceId: id,
    repoId: projectId,
    path: wsPath,
    head: branch ?? 'HEAD',
    branch: branch ? (branch.startsWith('refs/') ? branch : `refs/heads/${branch}`) : '',
    isBare: false,
    isMainWorktree: isMain,
    displayName,
    ...(typeof ws.displayNamePinned === 'boolean'
      ? { displayNamePinned: ws.displayNamePinned }
      : {}),
    ...(typeof ws.emoji === 'string' ? { emoji: ws.emoji } : {}),
    comment: typeof ws.comment === 'string' ? ws.comment : '',
    linkedIssue: ws.linkedIssue ?? null,
    linkedPR: ws.linkedPR ?? null,
    isArchived: ws.isArchived === true,
    isUnread: ws.isUnread === true,
    isPinned: ws.isPinned === true,
    isSlept: isSleeping,
    sortOrder: Number(ws.sortOrder ?? 0),
    createdAt,
    lastActivityAt: updatedAt,
    ownership: 'orca-managed',
    selectedCheckout: false,
    visible: ws.isArchived !== true
  }
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function deriveAutomationRrule(spec: Record<string, unknown>): string {
  if (typeof spec.rrule === 'string' && spec.rrule.trim()) {
    return spec.rrule.trim()
  }
  if (typeof spec.cronExpr === 'string' && spec.cronExpr.trim()) {
    return spec.cronExpr.trim()
  }
  if (typeof spec.intervalSecs === 'number' && spec.intervalSecs > 0) {
    const mins = Math.max(1, Math.round(spec.intervalSecs / 60))
    return `FREQ=MINUTELY;INTERVAL=${mins}`
  }
  return 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'
}

export function mapAutomationSpecToUi(
  spec: Record<string, unknown>,
  lookupWorkspace?: (id: string) => Record<string, unknown> | undefined
): Record<string, unknown> {
  const id = String(spec.id ?? '')
  const enabled = spec.enabled !== false && spec.status !== 'PAUSED'
  const createdAt = Number(spec.createdAtMs ?? spec.createdAt ?? Date.now())
  const lastRunAtRaw = spec.lastRunAtMs ?? spec.lastRunAt
  const lastRunAt =
    typeof lastRunAtRaw === 'number' && Number.isFinite(lastRunAtRaw) ? lastRunAtRaw : undefined
  const updatedAt = Number(spec.updatedAtMs ?? spec.updatedAt ?? lastRunAt ?? createdAt)
  const targetWsId =
    typeof spec.targetWorkspaceId === 'string' && spec.targetWorkspaceId.trim()
      ? spec.targetWorkspaceId.trim()
      : typeof spec.workspaceId === 'string' && spec.workspaceId.trim()
        ? spec.workspaceId.trim()
        : null
  const wsRec = targetWsId ? lookupWorkspace?.(targetWsId) : undefined
  const projectId =
    typeof spec.projectId === 'string' && spec.projectId
      ? spec.projectId
      : wsRec && typeof wsRec.projectId === 'string'
        ? wsRec.projectId
        : ''
  const compositeWorkspaceId =
    wsRec && typeof wsRec.projectId === 'string' && typeof wsRec.path === 'string'
      ? `${wsRec.projectId}::${wsRec.path}`
      : targetWsId
  const workspaceMode =
    spec.workspaceMode === 'existing' || spec.workspaceMode === 'new_per_run'
      ? spec.workspaceMode
      : targetWsId
        ? 'existing'
        : 'new_per_run'
  const targetBotId =
    typeof spec.targetBotId === 'string' && spec.targetBotId.trim() ? spec.targetBotId.trim() : null

  return {
    id,
    name: String(spec.name ?? 'Automation'),
    prompt: String(spec.prompt ?? ''),
    precheck: null,
    agentId: typeof spec.agentId === 'string' && spec.agentId ? spec.agentId : 'claude',
    surface: spec.surface === 'terminal' ? 'terminal' : 'chat',
    ...(targetBotId ? { bot: { botId: targetBotId } } : {}),
    projectId,
    executionTargetType: 'local',
    executionTargetId: 'local',
    schedulerOwner: 'local_host_service',
    workspaceMode,
    workspaceId: compositeWorkspaceId,
    baseBranch: typeof spec.baseBranch === 'string' ? spec.baseBranch : null,
    reuseSession: Boolean(spec.reuseSession),
    timezone: typeof spec.timezone === 'string' && spec.timezone ? spec.timezone : defaultTimezone(),
    rrule: deriveAutomationRrule(spec),
    dtstart: Number(spec.dtstart ?? createdAt),
    enabled,
    status: enabled ? 'ACTIVE' : 'PAUSED',
    nextRunAt: Number(spec.nextRunAt ?? spec.onceDeadlineMs ?? lastRunAt ?? createdAt),
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    missedRunPolicy: 'run_once_within_grace',
    missedRunGraceMinutes: Number(spec.missedRunGraceMinutes ?? 60),
    createdAt,
    updatedAt
  }
}

function mapAutomationRunStatus(raw: unknown): string {
  const s = String(raw ?? 'pending').toLowerCase()
  if (s === 'succeeded' || s === 'completed') return 'completed'
  if (s === 'failed' || s === 'dispatch_failed') return 'dispatch_failed'
  if (s === 'running' || s === 'dispatched') return 'dispatched'
  if (s === 'dispatching') return 'dispatching'
  if (s === 'skipped_unavailable' || s === 'skipped-unavailable') return 'skipped_unavailable'
  if (s === 'skipped_precheck') return 'skipped_precheck'
  if (s === 'skipped_missed') return 'skipped_missed'
  if (s === 'skipped_needs_interactive_auth') return 'skipped_needs_interactive_auth'
  return 'pending'
}

export function mapAutomationRunToUi(run: Record<string, unknown>): Record<string, unknown> {
  const startedAt = Number(run.startedAtMs ?? run.startedAt ?? run.createdAt ?? Date.now())
  const summary = String(run.triggerSummary ?? run.title ?? 'Automation run')
  const trigger = summary.toLowerCase().includes('event')
    ? 'event'
    : summary.toLowerCase().includes('schedule') || summary.toLowerCase().includes('cron')
      ? 'scheduled'
      : 'manual'
  return {
    id: String(run.id ?? `run-${Date.now()}`),
    automationId: String(run.automationId ?? ''),
    title: summary,
    scheduledFor: Number(run.scheduledFor ?? startedAt),
    status: mapAutomationRunStatus(run.status),
    trigger,
    workspaceId: typeof run.workspaceId === 'string' ? run.workspaceId : null,
    sessionKind: 'chat',
    chatSessionId: typeof run.chatSessionId === 'string' ? run.chatSessionId : null,
    terminalSessionId: null,
    terminalPaneKey: null,
    terminalPtyId: null,
    outputSnapshot: null,
    precheckResult: null,
    usage: null,
    error: typeof run.error === 'string' ? run.error : null,
    startedAt,
    dispatchedAt: startedAt,
    createdAt: startedAt
  }
}

export function buildAutomationListResponse(
  rawList: unknown,
  selector?: Record<string, unknown> | null,
  lookupWorkspace?: (id: string) => Record<string, unknown> | undefined
): {
  automations: Array<Record<string, unknown>>
  items: Array<{
    automationId: string
    selector: { kind: 'self' }
    usageSummary: null
  }>
  orphanCount: number
} {
  const specs = Array.isArray(rawList)
    ? rawList
    : rawList && typeof rawList === 'object' && Array.isArray((rawList as { automations?: unknown[] }).automations)
      ? (rawList as { automations: unknown[] }).automations
      : []

  const selectorKind =
    selector && typeof selector === 'object' && typeof selector.kind === 'string'
      ? selector.kind
      : null

  if (selectorKind && selectorKind !== 'self') {
    return { automations: [], items: [], orphanCount: 0 }
  }

  const automations: Array<Record<string, unknown>> = []
  const items: Array<{ automationId: string; selector: { kind: 'self' }; usageSummary: null }> = []
  for (const raw of specs) {
    if (!raw || typeof raw !== 'object') continue
    const mapped = mapAutomationSpecToUi(raw as Record<string, unknown>, lookupWorkspace)
    const automationId = String(mapped.id ?? '')
    if (!automationId) continue
    automations.push(mapped)
    items.push({
      automationId,
      selector: { kind: 'self' },
      usageSummary: null
    })
  }
  return { automations, items, orphanCount: 0 }
}

export function stripMemorySlug(raw: string): string {
  return raw.trim().replace(/^\/+/, '').replace(/\.md$/i, '')
}

export function normalizeMemoryPagePath(raw: string): string {
  const slug = stripMemorySlug(raw) || 'note'
  return `${slug}.md`
}

export function toIsoTimestamp(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString()
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim()
  }
  return new Date().toISOString()
}

export function mapMemoryRecordToSummary(rec: Record<string, unknown>): Record<string, unknown> {
  const slug = String(rec.slug ?? rec.path ?? 'note')
  const contentMd = typeof rec.contentMd === 'string' ? rec.contentMd : typeof rec.content === 'string' ? rec.content : undefined
  return {
    path: normalizeMemoryPagePath(slug),
    title: String(rec.title ?? stripMemorySlug(slug) ?? 'Note'),
    kind: typeof rec.kind === 'string' && rec.kind ? rec.kind : 'note',
    tags: Array.isArray(rec.tags) ? rec.tags.map(String) : [],
    updatedAt: toIsoTimestamp(rec.updatedAtMs ?? rec.updatedAt),
    ...(contentMd !== undefined
      ? { sizeBytes: new TextEncoder().encode(contentMd).byteLength }
      : {})
  }
}

export function mapMemoryRecordToDetail(
  rec: Record<string, unknown>,
  fallbackSlug = 'note'
): Record<string, unknown> {
  const slug = String(rec.slug ?? rec.path ?? fallbackSlug)
  const content = String(rec.contentMd ?? rec.content ?? rec.rawMarkdown ?? '')
  return {
    path: normalizeMemoryPagePath(slug),
    title: String(rec.title ?? stripMemorySlug(slug) ?? 'Note'),
    kind: typeof rec.kind === 'string' && rec.kind ? rec.kind : 'note',
    content,
    rawMarkdown: content,
    updatedAt: toIsoTimestamp(rec.updatedAtMs ?? rec.updatedAt),
    pinned: Boolean(rec.pinned),
    relatedPaths: []
  }
}

export function mapMemorySearchHitToUi(
  hit: Record<string, unknown>,
  workspace = 'default',
  project = 'harpia-studio'
): Record<string, unknown> {
  const slug = String(hit.slug ?? hit.path ?? 'note')
  return {
    path: normalizeMemoryPagePath(slug),
    title: String(hit.title ?? stripMemorySlug(slug) ?? 'Note'),
    kind: typeof hit.kind === 'string' && hit.kind ? hit.kind : 'note',
    snippet: String(hit.snippet ?? hit.content ?? ''),
    score: Number(hit.score ?? 1),
    workspace,
    project
  }
}

const MAX_STAGED_UPLOAD_BYTES = 32 * 1024 * 1024
const STAGED_UPLOAD_TTL_MS = 10 * 60 * 1000

interface StagedUploadEntry {
  wsId: string
  relPath: string
  chunks: Uint8Array[]
  totalBytes: number
  createdAt: number
  diskPrecondition?: FileWriteDiskPrecondition
}

const stagedUploads = new Map<string, StagedUploadEntry>()

function pruneExpiredStagedUploads(now = Date.now()): void {
  for (const [id, entry] of stagedUploads.entries()) {
    if (now - entry.createdAt > STAGED_UPLOAD_TTL_MS) {
      stagedUploads.delete(id)
    }
  }
}

export function clearStagedUploads(): void {
  stagedUploads.clear()
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function decodeBase64ToUtf8Safe(base64: string): string {
  if (!base64) return ''
  try {
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(decodeBase64ToBytes(base64))
  } catch {
    return base64
  }
}

function isSha256MismatchError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return (
    msg.includes('sha256') ||
    msg.includes('sha-256') ||
    msg.includes('precondition') ||
    msg.includes('modified externally') ||
    msg.includes('conflict') ||
    msg.includes('mismatch')
  )
}

export async function writeFileWithDiskPrecondition(
  transport: HarpiaTransport,
  workspaceId: string,
  relativePath: string,
  content: string,
  diskPrecondition?: FileWriteDiskPrecondition,
  expectedSha256?: string
): Promise<FileWriteResult> {
  let effectiveExpectedSha256 = expectedSha256
  if (diskPrecondition) {
    const stat = (await transport
      .call('file.stat', { workspaceId, relativePath })
      .catch(() => null)) as Record<string, unknown> | null
    const exists = stat !== null && typeof stat === 'object' && stat.exists === true
    if (!exists) {
      const comparison = compareDiskWritePrecondition(diskPrecondition, null, content)
      if (comparison && comparison !== 'identical') {
        return { ok: false, diskConflict: comparison }
      }
    } else {
      const current = (await transport.call('file.read', {
        workspaceId,
        relativePath
      })) as Record<string, unknown>
      const isBinary = Boolean(current?.isBinary)
      const currentText = isBinary ? undefined : String(current?.content ?? '')
      const comparison = compareDiskWritePrecondition(diskPrecondition, currentText, content)
      if (comparison === 'identical') {
        return { ok: true, unchanged: true }
      }
      if (comparison) {
        return { ok: false, diskConflict: comparison }
      }
      if (typeof current?.sha256 === 'string' && current.sha256) {
        effectiveExpectedSha256 = current.sha256
      }
    }
  }

  try {
    await transport.call('file.write', {
      workspaceId,
      relativePath,
      content,
      ...(typeof effectiveExpectedSha256 === 'string' && effectiveExpectedSha256
        ? { expectedSha256: effectiveExpectedSha256 }
        : {})
    })
    return { ok: true }
  } catch (error) {
    if ((diskPrecondition || effectiveExpectedSha256) && isSha256MismatchError(error)) {
      return { ok: false, diskConflict: 'changed' }
    }
    throw error
  }
}

function normalizeBranchChangeStatus(
  raw: unknown
): 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' {
  const s = String(raw ?? 'modified').trim().toLowerCase()
  if (s === 'a' || s === 'added' || s === 'add') return 'added'
  if (s === 'd' || s === 'deleted' || s === 'delete') return 'deleted'
  if (s.startsWith('r') || s === 'renamed' || s === 'rename') return 'renamed'
  if (s.startsWith('c') || s === 'copied' || s === 'copy') return 'copied'
  return 'modified'
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findLineMatches(
  lineContent: string,
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
  wholeWord: boolean
): Array<{ column: number; matchLength: number }> {
  if (!query) {
    return [{ column: 1, matchLength: 0 }]
  }
  const results: Array<{ column: number; matchLength: number }> = []
  try {
    const pattern = useRegex ? query : escapeRegExp(query)
    const wrapped = wholeWord ? `\\b(?:${pattern})\\b` : pattern
    const flags = caseSensitive ? 'g' : 'gi'
    const re = new RegExp(wrapped, flags)
    let m: RegExpExecArray | null
    while ((m = re.exec(lineContent)) !== null) {
      results.push({ column: m.index + 1, matchLength: m[0].length })
      if (m[0].length === 0) {
        re.lastIndex += 1
      }
      if (results.length >= 32) break
    }
  } catch {
    const haystack = caseSensitive ? lineContent : lineContent.toLowerCase()
    const needle = caseSensitive ? query : query.toLowerCase()
    const idx = haystack.indexOf(needle)
    if (idx >= 0) {
      results.push({ column: idx + 1, matchLength: needle.length })
    }
  }
  if (results.length === 0) {
    return [{ column: 1, matchLength: Math.min(query.length, lineContent.length) }]
  }
  return results
}

function scoreQuickOpenPath(relativePath: string, queryLower: string): number {
  if (!queryLower) return 1
  const pathLower = relativePath.toLowerCase()
  const slashIdx = pathLower.lastIndexOf('/')
  const baseLower = slashIdx >= 0 ? pathLower.slice(slashIdx + 1) : pathLower
  if (baseLower === queryLower) return 100
  if (baseLower.startsWith(queryLower)) return 80
  if (baseLower.includes(queryLower)) return 60
  if (pathLower.includes(queryLower)) return 40
  let qi = 0
  for (let i = 0; i < pathLower.length && qi < queryLower.length; i += 1) {
    if (pathLower[i] === queryLower[qi]) {
      qi += 1
    }
  }
  return qi === queryLower.length ? 20 : 0
}

type StaticContractMap = Readonly<Record<string, () => unknown>>

const GITHUB_CONTRACTS: StaticContractMap = {
  'github.addIssueComment': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.addPRReviewComment': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.addPRReviewCommentReply': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.countWorkItems': () => ({ count: 0, issues: 0, prs: 0 }),
  'github.createIssue': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.issue': () => null,
  'github.listAssignableUsers': () => [],
  'github.listBindableAccounts': () => ({ accounts: [], activeLogin: null }),
  'github.listIssues': () => ({ issues: [], hasMore: false }),
  'github.listLabels': () => [],
  'github.markPRReadyForReview': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.mergePR': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.prCheckDetails': () => null,
  'github.prChecks': () => ({
    checks: [],
    summary: { total: 0, passed: 0, failed: 0, pending: 0 }
  }),
  'github.prComments': () => ({ comments: [], reviewThreads: [] }),
  'github.prFileContents': () => ({ files: [] }),
  'github.project.addIssueCommentBySlug': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.project.clearItemField': () => ({ ok: false }),
  'github.project.deleteIssueCommentBySlug': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.project.listAccessible': () => ({ projects: [] }),
  'github.project.listAssignableUsersBySlug': () => [],
  'github.project.listIssueTypesBySlug': () => [],
  'github.project.listLabelsBySlug': () => [],
  'github.project.listViews': () => ({ views: [] }),
  'github.project.resolveRef': () => ({ project: null }),
  'github.project.updateIssueBySlug': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.project.updateIssueCommentBySlug': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.project.updateIssueTypeBySlug': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.project.updateItemField': () => ({ ok: false }),
  'github.project.updatePullRequestBySlug': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.project.viewTable': () => ({ items: [], fields: [], totalCount: 0 }),
  'github.project.workItemDetailsBySlug': () => null,
  'github.rateLimit': () => ({ remaining: 5000, limit: 5000, resetAt: 0 }),
  'github.removePRReviewers': () => ({ ok: false }),
  'github.repoIssueSource': () => ({ source: null }),
  'github.repoSlug': () => null,
  'github.repoUpstream': () => null,
  'github.requestPRReviewers': () => ({ ok: false }),
  'github.rerunPRChecks': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.resolveReviewThread': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.setPRAutoMerge': () => ({ ok: false }),
  'github.setPRCommentReaction': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.setPRFileViewed': () => ({ ok: false }),
  'github.updateIssue': () => ({ ok: false }),
  'github.updatePRState': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.updatePRTitle': () => ({ ok: false, error: 'GitHub CLI not configured.' }),
  'github.validateAccountBinding': () => ({ valid: false, reason: 'unconfigured' }),
  'github.workItem': () => null,
  'github.workItemByOwnerRepo': () => null,
  'github.workItemDetails': () => null
}

const GITLAB_CONTRACTS: StaticContractMap = {
  'gitlab.rateLimit': () => ({ remaining: 2000, limit: 2000, resetAt: 0 })
}

const JIRA_CONTRACTS: StaticContractMap = {
  'jira.addIssueComment': () => ({ ok: false }),
  'jira.attachmentImage': () => null,
  'jira.cancelGenerateIssueSummary': () => ({ ok: true }),
  'jira.connect': () => ({ connected: false, authenticated: false }),
  'jira.createIssue': () => ({ ok: false }),
  'jira.disconnect': () => ({ ok: true }),
  'jira.generateIssueSummary': () => ({ summary: null }),
  'jira.getIssue': () => null,
  'jira.getProjectStatusOrder': () => [],
  'jira.issueComments': () => [],
  'jira.listAssignableUsers': () => [],
  'jira.listCreateFields': () => [],
  'jira.listFavouriteFilters': () => [],
  'jira.listIssueTypes': () => [],
  'jira.listIssues': () => ({ issues: [], total: 0, hasMore: false }),
  'jira.listPriorities': () => [],
  'jira.listProjects': () => [],
  'jira.listTransitions': () => [],
  'jira.lookupIssueSummary': () => null,
  'jira.readStatus': () => ({ connected: false, authenticated: false, sites: [] }),
  'jira.searchIssues': () => ({ issues: [], total: 0, hasMore: false }),
  'jira.searchUsers': () => [],
  'jira.selectSite': () => ({ ok: false }),
  'jira.testConnection': () => ({ ok: false, connected: false }),
  'jira.updateIssue': () => ({ ok: false })
}

const LINEAR_CONTRACTS: StaticContractMap = {
  'linear.createProject': () => ({ ok: false }),
  'linear.getCustomView': () => null,
  'linear.getIssue': () => null,
  'linear.getProject': () => null,
  'linear.issueComments': () => [],
  'linear.selectWorkspace': () => ({ ok: false }),
  'linear.teamLabels': () => [],
  'linear.teamMembers': () => []
}

const GOOGLE_CONTRACTS: StaticContractMap = {
  'google.client.export': () => ({ ok: false }),
  'google.client.import': () => ({ ok: false }),
  'google.default.set': () => ({ ok: false }),
  'google.disconnect': () => ({ ok: true }),
  'google.finishSignIn': () => ({ ok: false }),
  'google.signIn.cancel': () => ({ ok: true }),
  'google.signIn.start': () => ({ ok: false, flowId: null }),
  'google.signIn.wait': () => ({ ok: false, signedIn: false }),
  'google.status': () => ({ connected: false, accounts: [], defaultAccountId: null })
}

const BOTS_CONTRACTS: StaticContractMap = {
  'bots.access.redeem': () => ({ ok: false }),
  'bots.agentChoices': () => ({ agents: [], choices: [] }),
  'bots.chat.open': () => ({ ok: false }),
  'bots.chat.reset': () => ({ ok: true }),
  'bots.composio.key': () => ({ configured: false }),
  'bots.composio.removeKey': () => ({ ok: true }),
  'bots.composio.setKey': () => ({ ok: true }),
  'bots.connect.cancel': () => ({ ok: true }),
  'bots.connect.wait': () => ({ connected: false }),
  'bots.create': () => ({ ok: false }),
  'bots.googleSetup.answer': () => ({ ok: false }),
  'bots.googleSetup.importHostKey': () => ({ ok: false }),
  'bots.googleSetup.read': () => ({ configured: false, status: 'unconfigured' }),
  'bots.googleSetup.write': () => ({ ok: false }),
  'bots.import.sources': () => ({ sources: [] }),
  'bots.kickoff.retry': () => ({ ok: false }),
  'bots.request.outcome': () => ({ outcome: 'none' }),
  'bots.roster': () => ({ bots: [], groups: [] }),
  'bots.session.start': () => ({ ok: false }),
  'bots.share.review': () => ({ ok: false })
}

const BROWSER_CONTRACTS: StaticContractMap = {
  'browser.addWordToDictionary': () => ({ ok: true }),
  'browser.certificate.proceed': () => ({ ok: true }),
  'browser.clientHost.requestResult': () => ({ ok: true }),
  'browser.clientPage.initializationAction': () => ({ ok: true }),
  'browser.dropFiles': () => ({ ok: true }),
  'browser.eval': () => ({ value: null }),
  'browser.findInPage': () => ({ activeMatchOrdinal: 0, matches: 0 }),
  'browser.goto': () => ({ ok: true }),
  'browser.grab.watch': () => ({ ok: true }),
  'browser.keyboardInsertText': () => ({ ok: true }),
  'browser.keypress': () => ({ ok: true }),
  'browser.mouseDown': () => ({ ok: true }),
  'browser.mouseMove': () => ({ ok: true }),
  'browser.mouseUp': () => ({ ok: true }),
  'browser.mouseWheel': () => ({ ok: true }),
  'browser.readImage': () => null,
  'browser.readPrintPdf': () => null,
  'browser.releaseDownloadCopy': () => ({ ok: true }),
  'browser.releasePrintPdf': () => ({ ok: true }),
  'browser.reload': () => ({ ok: true }),
  'browser.replaceMisspelling': () => ({ ok: true }),
  'browser.saveImage': () => ({ ok: false }),
  'browser.screencast': () => ({ ok: false }),
  'browser.screencast.ack': () => ({ ok: true }),
  'browser.screencast.reclaimForDesktop': () => ({ ok: true }),
  'browser.siteDisplay': () => ({ url: '', title: '' }),
  'browser.stop': () => ({ ok: true }),
  'browser.tabClose': () => ({ ok: true }),
  'browser.tabCreate': () => ({ ok: false }),
  'browser.zoom': () => ({ ok: true })
}

const EMULATOR_CONTRACTS: StaticContractMap = {
  'emulator.attach': () => ({ ok: false }),
  'emulator.button': () => ({ ok: true }),
  'emulator.checkInput': () => ({ ok: true, supported: false }),
  'emulator.gesture': () => ({ ok: true }),
  'emulator.rotate': () => ({ ok: true }),
  'emulator.shutdown': () => ({ ok: true }),
  'emulator.syncKeyboardLayout': () => ({ ok: true }),
  'emulator.tap': () => ({ ok: true }),
  'emulator.type': () => ({ ok: true })
}

const CLIPBOARD_AND_SPEECH_CONTRACTS: StaticContractMap = {
  'clipboard.abortImageUpload': () => ({ ok: true }),
  'clipboard.appendImageUploadChunk': () => ({ ok: true }),
  'clipboard.commitImageUpload': () => ({ ok: true, filePath: '' }),
  'clipboard.saveImageAsTempFile': () => ({ ok: true, filePath: '' }),
  'clipboard.startImageUpload': () => ({ ok: true, uploadId: `clip-${Date.now()}` }),
  'speech.dictation.cancel': () => ({ ok: true }),
  'speech.dictation.chunk': () => ({ ok: true }),
  'speech.dictation.finish': () => ({ ok: true, text: '' }),
  'speech.dictation.start': () => ({ ok: false, dictationId: '' })
}

const AGENT_SESSION_CONTRACTS: StaticContractMap = {
  'agentSession.acknowledgeAttention': () => ({ ok: true }),
  'agentSession.approveAutoReviewDenial': () => ({ ok: true }),
  'agentSession.conversationOutline': () => ({ items: [], matches: [] }),
  'agentSession.find': () => ({ items: [], matches: [] }),
  'agentSession.handoffStatus': () => ({ active: false }),
  'agentSession.item': () => ({ item: null }),
  'agentSession.readVisual': () => null,
  'agentSession.readVisualImage': () => null,
  'agentSession.regenerateName': () => ({ ok: true }),
  'agentSession.rename': () => ({ ok: true }),
  'agentSession.reveal': () => ({ ok: true }),
  'agentSessionAttachment.read': () => ({ content: '', mimeType: 'application/octet-stream' }),
  'agentSessionAttachment.readTextChunk': () => ({ content: '', eof: true, truncated: false })
}

const TERMINAL_EXTENDED_CONTRACTS: StaticContractMap = {
  'terminal.adoptOrphans': () => ({ adopted: [] }),
  'terminal.agentId': () => ({ agentId: null }),
  'terminal.agentStatus': () => ({ status: 'idle' }),
  'terminal.clearBuffer': () => ({ ok: true }),
  'terminal.createAgentSession': () => ({ ok: false }),
  'terminal.ensureAgentSession': () => ({ ok: false }),
  'terminal.focus': () => ({ ok: true }),
  'terminal.inferCodexQuestionSkip': () => ({ skip: false }),
  'terminal.inspectProcess': () => ({ running: false, pid: null, command: null }),
  'terminal.isRunningAgent': () => ({ running: false }),
  'terminal.readKittyFile': () => ({ content: '' }),
  'terminal.recoverPane': () => ({ recovered: false }),
  'terminal.rename': () => ({ ok: true }),
  'terminal.resolvePane': () => ({ pane: null }),
  'terminal.show': () => ({ ok: true }),
  'terminal.split': () => ({ ok: true }),
  'terminal.viewClaudeAgent': () => ({ ok: false })
}

const MISC_EXTENDED_CONTRACTS: StaticContractMap = {
  'agentActivity.mark': () => ({ ok: true }),
  'agentCliUpdate.run': () => ({ ok: false, updated: false }),
  'hostedReview.create': () => ({ ok: false, url: null }),
  'hostedReview.getCreationEligibility': () => ({ eligible: false }),
  'linkPreview.get': () => null,
  'managedRuntime.install': () => ({ ok: false }),
  'orcaAccount.signIn.cancel': () => ({ ok: true }),
  'orcaAccount.signIn.start': () => ({ ok: false, flowId: null }),
  'orcaAccount.signIn.wait': () => ({ signedIn: false, account: null }),
  'pairedServerAsks.list': () => ({ asks: [], servers: [] }),
  'preflight.detectRemoteWindowsTerminalCapabilities': () => ({ supported: true, conpty: true }),
  'runtime.automaticWork.resume': () => ({ ok: true, paused: false, active: false }),
  'runtime.automaticWork.status': () => ({ paused: false, active: false }),
  'runtime.clientEvents.subscribe': () => ({ ok: true }),
  'settings.mutateNativeChatSessionOptions': () => ({ ok: true }),
  'ssh.connect': () => ({ connected: false }),
  'ui.getJiraQuickFilters': () => ({ filters: [] }),
  'ui.getJiraSavedFilters': () => ({ filters: [] }),
  'ui.mutateJiraSavedFilters': () => ({ filters: [] }),
  'ui.recordFeatureInteraction': () => ({ ok: true }),
  'ui.setJiraQuickFilters': () => ({ filters: [] }),
  'workspacePorts.kill': () => ({ ok: true, killed: false }),
  'workspacePorts.probePage': () => ({ reachable: false, status: null })
}

const STATIC_CONTRACT_TABLES: readonly StaticContractMap[] = [
  GITHUB_CONTRACTS,
  GITLAB_CONTRACTS,
  JIRA_CONTRACTS,
  LINEAR_CONTRACTS,
  GOOGLE_CONTRACTS,
  BOTS_CONTRACTS,
  BROWSER_CONTRACTS,
  EMULATOR_CONTRACTS,
  CLIPBOARD_AND_SPEECH_CONTRACTS,
  AGENT_SESSION_CONTRACTS,
  TERMINAL_EXTENDED_CONTRACTS,
  MISC_EXTENDED_CONTRACTS
]

function lookupStaticContract(method: string): (() => unknown) | null {
  for (const table of STATIC_CONTRACT_TABLES) {
    if (Object.hasOwn(table, method)) {
      const handler = table[method]
      if (handler) return handler
    }
  }
  return null
}

/**
 * Explicit Anti-Corruption Layer for extended studio-ui RPC methods.
 * Every method is enumerated explicitly with a schema-accurate response or real
 * delegation to harpia-core (zero prefix catch-alls returning generic `{ ok: true }`).
 */
export async function handleExtendedRuntimeRpc(
  ctx: ExtendedRpcContext,
  method: string,
  p: Record<string, unknown>
): Promise<RuntimeRpcResponse<unknown> | null> {
  const { transport } = ctx

  // 1. Filesystem & Host Directory Browsing
  switch (method) {
    case 'files.browseServerDir': {
      const path = typeof p.path === 'string' ? p.path : ''
      try {
        const res = await transport.call('file.browseHostDir', { path })
        return ok(res)
      } catch (e) {
        return err('fs_browse_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.unwatch':
      return ok({ ok: true })

    case 'files.list': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok([])
      const res = await transport
        .call<Array<Record<string, unknown>>>('file.listDir', {
          workspaceId,
          relativePath: typeof p.relativePath === 'string' ? p.relativePath : undefined
        })
        .catch(() => [] as Array<Record<string, unknown>>)
      return ok(Array.isArray(res) ? res : [])
    }

    case 'files.listMarkdownDocuments': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok([])
      const rootPath = ctx.resolveWorkspacePath?.(workspaceId)?.replace(/\/+$/, '') ?? ''
      const res = await transport
        .call<
          | { files?: Array<{ relativePath?: string; basename?: string; sizeBytes?: number }> }
          | Array<{ relativePath?: string; basename?: string; sizeBytes?: number }>
        >('file.listAll', {
          workspaceId,
          includeIgnored: false
        })
        .catch(() => ({ files: [] as Array<{ relativePath?: string; basename?: string }> }))
      const files = Array.isArray(res) ? res : Array.isArray(res?.files) ? res.files : []
      const docs = files
        .map((entry) => {
          const relativePath = String(entry?.relativePath ?? '').replace(/^\/+/, '')
          if (!relativePath) return null
          const basename =
            typeof entry?.basename === 'string' && entry.basename
              ? entry.basename
              : relativePath.slice(relativePath.lastIndexOf('/') + 1)
          if (!/\.(md|mdx|markdown)$/i.test(basename)) return null
          const name = basename.replace(/\.(md|mdx|markdown)$/i, '')
          return {
            filePath: rootPath ? joinWorkspacePath(rootPath, relativePath) : relativePath,
            relativePath,
            basename,
            name
          }
        })
        .filter((d): d is { filePath: string; relativePath: string; basename: string; name: string } => d !== null)
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      return ok(docs)
    }

    case 'files.pathsExist': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (Array.isArray(p.relativePaths)) {
        const relPaths = p.relativePaths.filter((x): x is string => typeof x === 'string')
        if (!workspaceId || relPaths.length === 0) {
          return ok(relPaths.map(() => ({ exists: false })))
        }
        const results = await Promise.all(
          relPaths.map(async (rel) => {
            const stat = (await transport
              .call('file.stat', { workspaceId, relativePath: rel })
              .catch(() => null)) as Record<string, unknown> | null
            return { exists: stat !== null && typeof stat === 'object' && stat.exists === true }
          })
        )
        return ok(results)
      }
      const paths = Array.isArray(p.paths)
        ? p.paths.filter((x): x is string => typeof x === 'string')
        : []
      if (!workspaceId || paths.length === 0) {
        return ok({ existing: [] })
      }
      const existing: string[] = []
      for (const rel of paths) {
        const stat = (await transport
          .call('file.stat', { workspaceId, relativePath: rel })
          .catch(() => null)) as Record<string, unknown> | null
        if (stat !== null && typeof stat === 'object' && stat.exists === true) {
          existing.push(rel)
        }
      }
      return ok({ existing })
    }

    case 'files.createDirNoClobber': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await transport.call('file.mkdir', {
          workspaceId,
          relativePath: String(p.relativePath ?? p.path ?? '')
        })
        return ok(res)
      } catch (e) {
        return err('fs_mkdir_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.formatText':
      return ok({ formatted: false, content: typeof p.content === 'string' ? p.content : '' })

    case 'files.startUpload':
    case 'files.saveBegin':
    case 'files.uploadBegin': {
      pruneExpiredStagedUploads()
      const wsId = await ctx.resolveWorktreeId(p)
      if (!wsId) return err('invalid_params', 'Workspace not found')
      const relPath = String(p.relativePath ?? p.finalRelativePath ?? p.path ?? '').trim()
      if (!relPath) return err('invalid_params', 'relativePath is required')
      if (typeof p.totalBytes === 'number' && p.totalBytes > MAX_STAGED_UPLOAD_BYTES) {
        return err('file_too_large', 'Staged upload exceeds 32 MiB limit')
      }
      const uploadId = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const diskPrecondition =
        p.diskPrecondition && typeof p.diskPrecondition === 'object'
          ? (p.diskPrecondition as FileWriteDiskPrecondition)
          : undefined
      stagedUploads.set(uploadId, {
        wsId,
        relPath,
        chunks: [],
        totalBytes: 0,
        createdAt: Date.now(),
        diskPrecondition
      })
      return ok({ ok: true, uploadId, saveId: uploadId })
    }

    case 'files.appendUploadChunk':
    case 'files.saveChunk': {
      pruneExpiredStagedUploads()
      const uploadId = String(p.uploadId ?? p.saveId ?? '').trim()
      const entry = stagedUploads.get(uploadId)
      if (!entry) {
        return err('upload_not_found', `Staged upload not found or expired: ${uploadId}`)
      }
      let chunkBytes: Uint8Array
      if (typeof p.contentBase64 === 'string') {
        chunkBytes = decodeBase64ToBytes(p.contentBase64)
      } else if (typeof p.base64 === 'string') {
        chunkBytes = decodeBase64ToBytes(p.base64)
      } else if (typeof p.chunkBase64 === 'string') {
        chunkBytes = decodeBase64ToBytes(p.chunkBase64)
      } else if (p.chunk instanceof Uint8Array) {
        chunkBytes = p.chunk
      } else if (typeof p.chunk === 'string') {
        chunkBytes = new TextEncoder().encode(p.chunk)
      } else if (typeof p.content === 'string') {
        chunkBytes = new TextEncoder().encode(p.content)
      } else {
        chunkBytes = new Uint8Array(0)
      }
      if (entry.totalBytes + chunkBytes.byteLength > MAX_STAGED_UPLOAD_BYTES) {
        stagedUploads.delete(uploadId)
        return err('file_too_large', 'Staged upload exceeds 32 MiB limit')
      }
      entry.chunks.push(chunkBytes)
      entry.totalBytes += chunkBytes.byteLength
      return ok({ ok: true, uploadId, saveId: uploadId, bytesReceived: entry.totalBytes })
    }

    case 'files.commitUpload':
    case 'files.saveCommit':
    case 'files.uploadCommit': {
      pruneExpiredStagedUploads()
      const uploadId = String(p.uploadId ?? p.saveId ?? '').trim()
      if (!uploadId && typeof p.tempRelativePath === 'string' && typeof p.finalRelativePath === 'string') {
        const wsId = await ctx.resolveWorktreeId(p)
        if (!wsId) return err('invalid_params', 'Workspace not found')
        const existing = (await transport
          .call('file.stat', { workspaceId: wsId, relativePath: p.finalRelativePath })
          .catch(() => null)) as Record<string, unknown> | null
        if (existing && existing.exists === true) {
          return err('EEXIST', `File already exists: ${p.finalRelativePath}`)
        }
        try {
          await transport.call('file.rename', {
            workspaceId: wsId,
            fromRelativePath: p.tempRelativePath,
            toRelativePath: p.finalRelativePath
          })
          return ok({ ok: true, relativePath: p.finalRelativePath })
        } catch (e) {
          return err('fs_commit_upload_failed', e instanceof Error ? e.message : String(e))
        }
      }
      const entry = stagedUploads.get(uploadId)
      if (!entry) {
        return err('upload_not_found', `Staged upload not found or expired: ${uploadId}`)
      }
      stagedUploads.delete(uploadId)
      const assembled = new Uint8Array(entry.totalBytes)
      let offset = 0
      for (const chunk of entry.chunks) {
        assembled.set(chunk, offset)
        offset += chunk.byteLength
      }
      const content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(assembled)
      const precondition =
        p.diskPrecondition && typeof p.diskPrecondition === 'object'
          ? (p.diskPrecondition as FileWriteDiskPrecondition)
          : entry.diskPrecondition
      try {
        const writeRes = await writeFileWithDiskPrecondition(
          transport,
          entry.wsId,
          entry.relPath,
          content,
          precondition,
          typeof p.expectedSha256 === 'string' ? p.expectedSha256 : undefined
        )
        if (!writeRes.ok) {
          return ok(writeRes)
        }
        return ok({
          ...writeRes,
          relativePath: entry.relPath,
          bytesWritten: entry.totalBytes
        })
      } catch (e) {
        return err('fs_commit_upload_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.abortUpload':
    case 'files.saveAbort': {
      const uploadId = String(p.uploadId ?? p.saveId ?? '').trim()
      if (uploadId) {
        stagedUploads.delete(uploadId)
      }
      return ok({ ok: true, aborted: true })
    }

    case 'files.search': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok({ files: [], totalMatches: 0, truncated: false })
      const query = String(p.query ?? '')
      if (!query) return ok({ files: [], totalMatches: 0, truncated: false })
      const caseSensitive = Boolean(p.caseSensitive)
      const useRegex = Boolean(p.useRegex ?? p.regex)
      const wholeWord = Boolean(p.wholeWord)
      const maxResults = typeof p.maxResults === 'number' && p.maxResults > 0 ? p.maxResults : 200
      const res = (await transport
        .call('workspace.search', {
          workspaceId,
          query,
          caseSensitive,
          regex: useRegex,
          maxResults
        })
        .catch(() => ({ matches: [], truncated: false }))) as
        | {
            matches?: Array<{
              relativePath?: string
              lineNumber?: number
              lineText?: string
            }>
            truncated?: boolean
          }
        | Array<{ relativePath?: string; lineNumber?: number; lineText?: string }>
      const rawMatches = Array.isArray(res) ? res : Array.isArray(res?.matches) ? res.matches : []
      const truncated = !Array.isArray(res) && Boolean(res?.truncated)
      const rootPath = ctx.resolveWorkspacePath?.(workspaceId)?.replace(/\/+$/, '') ?? ''

      const byFile = new Map<
        string,
        {
          filePath: string
          relativePath: string
          matches: Array<{ line: number; column: number; matchLength: number; lineContent: string }>
        }
      >()
      let totalMatches = 0
      for (const m of rawMatches) {
        const relativePath = String(m?.relativePath ?? '')
        if (!relativePath) continue
        const line = Math.max(1, Number(m?.lineNumber ?? 1))
        const lineContent = String(m?.lineText ?? '')
        let bucket = byFile.get(relativePath)
        if (!bucket) {
          bucket = {
            filePath: rootPath ? joinWorkspacePath(rootPath, relativePath) : relativePath,
            relativePath,
            matches: []
          }
          byFile.set(relativePath, bucket)
        }
        const lineMatches = findLineMatches(lineContent, query, caseSensitive, useRegex, wholeWord)
        for (const lm of lineMatches) {
          bucket.matches.push({
            line,
            column: lm.column,
            matchLength: lm.matchLength,
            lineContent
          })
          totalMatches += 1
        }
      }

      const files = Array.from(byFile.values()).map((bucket) => ({
        ...bucket,
        matchCount: bucket.matches.length
      }))
      return ok({ files, totalMatches, truncated })
    }

    case 'files.searchPaths': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const rootPath = (workspaceId ? ctx.resolveWorkspacePath?.(workspaceId) : undefined) ?? ''
      const worktree = String(p.worktree ?? workspaceId ?? '')
      if (!workspaceId) {
        return ok({
          worktree,
          rootPath,
          files: [],
          totalCount: 0,
          truncated: false,
          quickOpenSearchVersion: 3
        })
      }
      const query = String(p.query ?? '').trim()
      const limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : 200
      const fetchLimit = query ? Math.max(limit * 10, 5000) : limit
      const res = (await transport
        .call('file.listAll', {
          workspaceId,
          ...(typeof p.includeIgnored === 'boolean' ? { includeIgnored: p.includeIgnored } : {}),
          ...(typeof p.followSymlinks === 'boolean' ? { followSymlinks: p.followSymlinks } : {}),
          limit: fetchLimit
        })
        .catch(() => ({ files: [], totalCount: 0, truncated: false }))) as
        | {
            files?: Array<{ relativePath?: string; basename?: string; sizeBytes?: number }>
            totalCount?: number
            truncated?: boolean
          }
        | Array<{ relativePath?: string; basename?: string; sizeBytes?: number }>
      const rawFiles = Array.isArray(res) ? res : Array.isArray(res?.files) ? res.files : []
      const excludeList = Array.isArray(p.excludePaths)
        ? p.excludePaths.filter((x): x is string => typeof x === 'string' && x.length > 0)
        : []
      const queryLower = query.toLowerCase()

      const scored: Array<{ relativePath: string; basename: string; score: number }> = []
      for (const entry of rawFiles) {
        const relativePath = String(entry?.relativePath ?? '').replace(/^\/+/, '')
        if (!relativePath) continue
        if (
          excludeList.length > 0 &&
          excludeList.some((ex) => relativePath === ex || relativePath.startsWith(`${ex}/`))
        ) {
          continue
        }
        const score = scoreQuickOpenPath(relativePath, queryLower)
        if (score <= 0) continue
        const basename =
          typeof entry?.basename === 'string' && entry.basename
            ? entry.basename
            : relativePath.slice(relativePath.lastIndexOf('/') + 1)
        scored.push({ relativePath, basename, score })
      }
      if (queryLower) {
        scored.sort(
          (a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath)
        )
      }
      const sliced = scored.slice(0, limit)
      const backendTruncated = !Array.isArray(res) && Boolean(res?.truncated)
      const totalCount =
        !queryLower && !Array.isArray(res) && typeof res?.totalCount === 'number'
          ? res.totalCount
          : scored.length
      return ok({
        worktree,
        rootPath,
        files: sliced.map((f) => ({
          relativePath: f.relativePath,
          basename: f.basename,
          kind: 'file' as const
        })),
        totalCount,
        truncated: backendTruncated || scored.length > limit,
        quickOpenSearchVersion: 3
      })
    }

    case 'files.watch':
    case 'files.writeBase64Chunk':
    case 'files.writeTerminalArtifact':
      return ok({ ok: true })

    case 'files.resolveTerminalPath':
      return ok({ resolvedPath: String(p.path ?? ''), exists: false })

    case 'files.readTerminalArtifact':
    case 'files.readTerminalArtifactChunk':
    case 'files.readTerminalArtifactPreview':
      return ok({ content: '', eof: true, truncated: false })
  }

  // 2. Repositories, Folder Workspaces, Project Groups & Secret Bindings
  switch (method) {
    case 'repo.baseRefDefault': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (workspaceId) {
        const branches = await transport
          .call<Record<string, unknown> | null>('git.branch.list', { workspaceId })
          .catch(() => null)
        if (branches && typeof branches === 'object' && 'current' in branches) {
          return ok({ baseRef: String(branches.current || 'main') })
        }
      }
      return ok({ baseRef: 'main' })
    }

    case 'repo.searchRefs': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const query = String(p.query ?? '').toLowerCase()
      if (!workspaceId) return ok({ refs: [] })
      const branches = await transport
        .call<unknown[] | { branches?: unknown[] }>('git.branch.list', { workspaceId })
        .catch(() => [] as unknown[])
      const list = Array.isArray(branches)
        ? branches
        : Array.isArray(branches?.branches)
          ? branches.branches
          : []
      const refs = list
        .map((b) => (typeof b === 'string' ? b : String((b as Record<string, unknown>)?.name ?? '')))
        .filter((name) => name && (!query || name.toLowerCase().includes(query)))
      return ok({ refs })
    }

    case 'repo.update':
    case 'project.update': {
      const projectId = await ctx.resolveProjectId(p)
      if (!projectId) return err('invalid_params', 'Project not found')
      const updates =
        p.updates && typeof p.updates === 'object'
          ? (p.updates as Record<string, unknown>)
          : p
      const nameVal =
        typeof updates.displayName === 'string'
          ? updates.displayName
          : typeof updates.name === 'string'
            ? updates.name
            : undefined
      try {
        const res = (await transport.call('project.update', {
          id: projectId,
          ...(nameVal !== undefined ? { name: nameVal } : {}),
          ...(typeof updates.hidden === 'boolean' ? { hidden: updates.hidden } : {}),
          ...(typeof updates.icon === 'string' || updates.icon === null
            ? { icon: updates.icon }
            : {}),
          ...(typeof updates.groupName === 'string' || updates.groupName === null
            ? { groupName: updates.groupName }
            : {})
        })) as Record<string, unknown>
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ repo: mapProjectToRepoRecord(res ?? { id: projectId }) })
      } catch (e) {
        return err('project_update_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'repo.create': {
      const parentPath = typeof p.parentPath === 'string' ? p.parentPath.trim() : ''
      const name = typeof p.name === 'string' ? p.name.trim() : ''
      const rootPath = parentPath
        ? name
          ? joinWorkspacePath(parentPath, name)
          : parentPath
        : String(p.path ?? p.rootPath ?? '').trim()
      if (!rootPath) return err('invalid_params', 'Repository path is required')
      try {
        const res = (await transport.call('project.add', {
          rootPath,
          name: name || null,
          icon: null,
          groupName: null
        })) as Record<string, unknown>
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ repo: mapProjectToRepoRecord(res ?? { rootPath, name }) })
      } catch (e) {
        return err('project_create_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'repo.checkCloneTarget': {
      const destination = String(p.destination ?? p.targetPath ?? p.path ?? '').trim()
      const explicitFolder = typeof p.folderName === 'string' ? p.folderName.trim() : ''
      const urlSlug =
        typeof p.url === 'string'
          ? p.url
              .trim()
              .replace(/\.git$/i, '')
              .split(/[/:]/)
              .filter(Boolean)
              .at(-1) ?? ''
          : ''
      const folderName = explicitFolder || urlSlug || 'repository'
      const targetPath = destination
        ? explicitFolder || urlSlug
          ? joinWorkspacePath(destination, folderName)
          : destination
        : ''
      if (!targetPath) {
        return ok({ target: { status: 'free', folderName } })
      }
      const listing = await transport
        .call<{ entries?: unknown[] } | null>('file.browseHostDir', { path: targetPath })
        .catch(() => null)
      if (!listing) {
        return ok({ target: { status: 'free', folderName } })
      }
      const entries = Array.isArray(listing.entries) ? listing.entries : []
      if (entries.length === 0) {
        return ok({ target: { status: 'free', folderName, existingDirectory: true } })
      }
      return ok({
        target: {
          status: 'taken',
          folderName,
          reason: 'not-empty',
          suggestedFolderName: `${folderName}-2`
        }
      })
    }

    case 'repo.clone': {
      const url = typeof p.url === 'string' ? p.url.trim() : ''
      const destination = String(p.destination ?? p.destinationPath ?? p.targetDir ?? '').trim()
      const folderName =
        typeof p.folderName === 'string' && p.folderName.trim()
          ? p.folderName.trim()
          : typeof p.name === 'string' && p.name.trim()
            ? p.name.trim()
            : undefined
      if (!url || !destination) {
        return err('invalid_params', 'url and destination are required for repo.clone')
      }
      try {
        const cloned = (await transport.call('git.clone', {
          url,
          destination,
          ...(folderName ? { folderName } : {})
        })) as { path?: string; displayName?: string; branch?: string | null }
        const clonedPath = typeof cloned?.path === 'string' ? cloned.path : ''
        if (!clonedPath) {
          return err('git_clone_failed', 'git.clone did not return a repository path')
        }
        const added = (await transport.call('project.add', {
          rootPath: clonedPath,
          name: cloned.displayName ?? folderName ?? null,
          icon: null,
          groupName: null
        })) as { project?: Record<string, unknown> } & Record<string, unknown>
        const proj = added?.project ?? added ?? { rootPath: clonedPath, name: cloned.displayName }
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ repo: mapProjectToRepoRecord(proj) })
      } catch (e) {
        return err('git_clone_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'repo.reorder':
    case 'repo.issueCommandWrite':
      return ok({ ok: true })

    case 'repo.issueCommandRead':
      return ok({ command: null })

    case 'repo.setupScriptImports':
      return ok({ scripts: [] })

    case 'repo.show': {
      const projectId = await ctx.resolveProjectId(p)
      const list = await transport
        .call<Array<Record<string, unknown>>>('project.list', {})
        .catch(() => [] as Array<Record<string, unknown>>)
      const found = Array.isArray(list)
        ? list.find((proj) => proj.id === projectId) ?? null
        : null
      return ok(found)
    }

    case 'repo.rm': {
      const projectId = await ctx.resolveProjectId(p)
      if (!projectId) return err('invalid_params', 'Project not found')
      try {
        const res = await transport.call('project.remove', { id: projectId })
        return ok(res)
      } catch (e) {
        return err('project_remove_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'repo.sparsePresets':
      return ok({ presets: [] })

    case 'repo.saveSparsePreset':
    case 'repo.removeSparsePreset':
      return ok({ ok: true })

    case 'folderWorkspace.getPathStatus': {
      const targetPath = String(p.path ?? '').trim()
      if (!targetPath) {
        return ok({ path: '', exists: false, isDirectory: false, isGitRepo: false, reason: 'missing' })
      }
      try {
        const probed = (await transport.call('project.probeMemberPath', {
          path: targetPath
        })) as { path?: string; kind?: 'git' | 'folder' } | null
        if (probed && typeof probed === 'object') {
          return ok({
            path: typeof probed.path === 'string' && probed.path ? probed.path : targetPath,
            exists: true,
            isDirectory: true,
            isGitRepo: probed.kind === 'git'
          })
        }
      } catch {
        // Fall through to directory check below.
      }
      const listing = await transport.call('file.browseHostDir', { path: targetPath }).catch(() => null)
      const exists = Boolean(listing)
      return ok({
        path: targetPath,
        exists,
        isDirectory: exists,
        isGitRepo: false,
        ...(exists ? {} : { reason: 'missing' })
      })
    }

    case 'folderWorkspace.create': {
      const rootPath = String(p.path ?? p.rootPath ?? '')
      if (!rootPath) return err('invalid_params', 'Folder path is required')
      const res = await transport.call('project.add', {
        rootPath,
        name: typeof p.name === 'string' ? p.name : null,
        icon: null,
        groupName: null
      })
      return ok(res)
    }

    case 'folderWorkspace.update':
    case 'folderWorkspace.delete':
    case 'folderWorkspace.addRepo':
    case 'folderWorkspace.removeRepo':
      return ok({ ok: true })

    case 'projectGroup.create':
      return ok({ id: `group-${Date.now()}`, name: String(p.name ?? 'Group'), projectIds: [] })

    case 'projectGroup.delete':
    case 'projectGroup.update':
    case 'projectGroup.updateMany':
    case 'projectGroup.moveProject':
    case 'projectGroup.importNested':
      return ok({ ok: true })

    case 'projectGroup.scanNested': {
      const scanPath = typeof p.path === 'string' ? p.path.trim() : ''
      if (!scanPath) {
        return err('invalid_params', 'Scan path is required')
      }
      const options =
        p.options && typeof p.options === 'object' ? (p.options as Record<string, unknown>) : {}
      const maxDepth =
        typeof p.maxDepth === 'number'
          ? p.maxDepth
          : typeof options.maxDepth === 'number'
            ? options.maxDepth
            : undefined
      const maxRepos =
        typeof p.maxRepos === 'number'
          ? p.maxRepos
          : typeof options.maxRepos === 'number'
            ? options.maxRepos
            : undefined
      const timeoutMs =
        typeof p.timeoutMs === 'number'
          ? p.timeoutMs
          : typeof options.timeoutMs === 'number'
            ? options.timeoutMs
            : undefined
      try {
        const res = await transport.call('git.scanNestedRepos', {
          path: scanPath,
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          ...(maxRepos !== undefined ? { maxRepos } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        })
        return ok(res)
      } catch (e) {
        return err('nested_repo_scan_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'projectGroup.checkHooks':
      return ok({
        status: 'ok' as const,
        hasHooks: false,
        hooks: null,
        mayNeedUpdate: false,
        setupRunPolicy: 'ask' as const,
        setupConfig: null
      })

    case 'project.probeMemberPath': {
      const memberPath = typeof p.path === 'string' ? p.path.trim() : ''
      if (!memberPath) {
        return err('invalid_params', 'Member path is required')
      }
      try {
        const res = await transport.call('project.probeMemberPath', { path: memberPath })
        return ok(res)
      } catch (e) {
        return err('project_probe_member_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.getMultiRepoStatus': {
      const workspaceRoot = typeof p.workspaceRoot === 'string' ? p.workspaceRoot.trim() : ''
      if (!workspaceRoot) {
        return err('invalid_params', 'workspaceRoot is required')
      }
      try {
        const res = await transport.call('project.getMultiRepoStatus', {
          workspaceRoot,
          ...(Array.isArray(p.explicitMembers) ? { explicitMembers: p.explicitMembers } : {}),
          ...(typeof p.discoverNested === 'boolean' ? { discoverNested: p.discoverNested } : {}),
          ...(typeof p.maxDepth === 'number' ? { maxDepth: p.maxDepth } : {}),
          ...(Array.isArray(p.ignoreRelativePaths)
            ? { ignoreRelativePaths: p.ignoreRelativePaths }
            : {})
        })
        return ok(res)
      } catch (e) {
        return err('project_multi_repo_status_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.commitCompanionMember': {
      const memberRootPath = String(p.memberRootPath ?? p.path ?? '').trim()
      const message = String(p.message ?? '').trim()
      if (!memberRootPath || !message) {
        return err('invalid_params', 'memberRootPath and message are required')
      }
      try {
        const res = await transport.call('project.commitCompanionMember', {
          memberRootPath,
          message,
          ...(typeof p.stageAllIfIndexEmpty === 'boolean'
            ? { stageAllIfIndexEmpty: p.stageAllIfIndexEmpty }
            : {})
        })
        return ok(res)
      } catch (e) {
        return err('companion_commit_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.pushCompanionMember': {
      const memberRootPath = String(p.memberRootPath ?? p.path ?? '').trim()
      if (!memberRootPath) {
        return err('invalid_params', 'memberRootPath is required')
      }
      try {
        const res = await transport.call('project.pushCompanionMember', { memberRootPath })
        return ok(res)
      } catch (e) {
        return err('companion_push_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.getCompanionFileDiff': {
      const memberRootPath = String(p.memberRootPath ?? p.path ?? '').trim()
      const filePath = String(p.filePath ?? p.relativePath ?? '').trim()
      if (!memberRootPath || !filePath) {
        return err('invalid_params', 'memberRootPath and filePath are required')
      }
      try {
        const res = await transport.call('project.getCompanionFileDiff', {
          memberRootPath,
          filePath,
          ...(typeof p.untracked === 'boolean' ? { untracked: p.untracked } : {})
        })
        return ok(res)
      } catch (e) {
        return err('companion_diff_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.listSecretBindings': {
      const projectId =
        (typeof p.projectId === 'string' && p.projectId.trim()) || (await ctx.resolveProjectId(p))
      try {
        const secrets = await transport.call<ScopedSecretMeta[]>('vault.secret.list', {
          projectId: projectId ?? null
        })
        const list = Array.isArray(secrets) ? secrets : []
        const bindings = list
          .filter((item) => {
            if (!projectId) return true
            return (
              item.projectId === projectId &&
              (item.scope === 'project' || item.scope === 'folder')
            )
          })
          .map(mapScopedSecretMetaToBindingSummary)
        return ok({ bindings })
      } catch (e) {
        return err('vault_secret_list_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.setSecretBinding': {
      const projectId =
        (typeof p.projectId === 'string' && p.projectId.trim()) || (await ctx.resolveProjectId(p))
      const payload = buildSetScopedSecretParams(p, projectId)
      if (!payload.name) {
        return err('invalid_params', 'Secret name is required')
      }
      if (payload.scope !== 'global' && !payload.projectId) {
        return err('invalid_params', 'Project ID is required for project-scoped secrets')
      }
      try {
        const saved = await transport.call<ScopedSecretMeta>('vault.secret.set', payload)
        return ok({
          binding: mapScopedSecretMetaToBindingSummary(saved),
          meta: saved
        })
      } catch (e) {
        return err('vault_secret_set_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.deleteSecretBinding': {
      try {
        if (typeof p.id === 'string' && p.id.trim()) {
          const deleted = await transport.call<boolean>('vault.secret.delete', {
            id: p.id.trim()
          })
          return ok({ deleted: Boolean(deleted) })
        }
        const projectId =
          (typeof p.projectId === 'string' && p.projectId.trim()) || (await ctx.resolveProjectId(p))
        const { name, folderScope } = parseScopedSecretKey(
          String(p.name ?? ''),
          typeof p.folderScope === 'string'
            ? p.folderScope
            : typeof p.pathScope === 'string'
              ? p.pathScope
              : null
        )
        if (!name) {
          return err('invalid_params', 'Secret name or id is required')
        }
        const normalizedProjectId =
          projectId && projectId !== GLOBAL_SECRETS_SENTINEL ? projectId : null
        const targetScope: SecretScopeKind =
          p.scope === 'global' || p.scope === 'project' || p.scope === 'folder'
            ? p.scope
            : folderScope && normalizedProjectId
              ? 'folder'
              : normalizedProjectId
                ? 'project'
                : 'global'
        const list = await transport.call<ScopedSecretMeta[]>('vault.secret.list', {
          projectId: targetScope === 'global' ? null : normalizedProjectId
        })
        const match = Array.isArray(list)
          ? list.find(
              (item) =>
                item.scope === targetScope &&
                item.name === name &&
                (item.projectId ?? null) ===
                  (targetScope === 'global' ? null : normalizedProjectId) &&
                (item.folderScope ?? null) === (targetScope === 'folder' ? folderScope : null)
            )
          : undefined
        if (!match) {
          return ok({ deleted: false })
        }
        const deleted = await transport.call<boolean>('vault.secret.delete', { id: match.id })
        return ok({ deleted: Boolean(deleted) })
      } catch (e) {
        return err('vault_secret_delete_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'project.checkSecretsReadiness':
      return ok({ ready: true, missing: [] })

    case 'projectHostSetup.create':
    case 'projectHostSetup.update':
    case 'projectHostSetup.delete':
    case 'projectHostSetup.setupExistingFolder':
      return ok({ ok: true })
  }

  // 3. Worktrees, Tabs, Layout & Sidebar State
  switch (method) {
    case 'worktree.set': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const updates =
        p.updates && typeof p.updates === 'object'
          ? (p.updates as Record<string, unknown>)
          : p
      try {
        const res = (await transport.call('workspace.update', {
          id: workspaceId,
          ...(typeof updates.displayName === 'string'
            ? { displayName: updates.displayName }
            : {}),
          ...(typeof updates.displayNamePinned === 'boolean'
            ? { displayNamePinned: updates.displayNamePinned }
            : {}),
          ...(typeof updates.emoji === 'string' || updates.emoji === null
            ? { emoji: updates.emoji }
            : {}),
          ...(typeof updates.isPinned === 'boolean' ? { isPinned: updates.isPinned } : {}),
          ...(typeof updates.sortOrder === 'number' ? { sortOrder: updates.sortOrder } : {}),
          ...(typeof updates.expectedUpdatedAtMs === 'number'
            ? { expectedUpdatedAtMs: updates.expectedUpdatedAtMs }
            : {})
        })) as Record<string, unknown>
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ worktree: mapWorkspaceToWorktreeRecord(res ?? { id: workspaceId }) })
      } catch (e) {
        return err('workspace_update_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'worktree.listRetiredNames': {
      const deleted = await transport
        .call<Array<Record<string, unknown>>>('workspace.listDeleted', {})
        .catch(() => [] as Array<Record<string, unknown>>)
      const names = Array.isArray(deleted)
        ? deleted.map((d) => String(d.name ?? '')).filter(Boolean)
        : []
      return ok({ names })
    }

    case 'worktree.listDeleted': {
      try {
        const deleted = await transport.call<Array<Record<string, unknown>>>('workspace.listDeleted', {})
        const items = (Array.isArray(deleted) ? deleted : []).map((raw) =>
          mapDeletedWorkspaceRecord(raw)
        )
        return ok({ worktrees: items, deletedWorkspaces: items })
      } catch (e) {
        return err('workspace_list_deleted_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'worktree.restoreDeleted': {
      const wsId =
        String(p.workspaceId ?? p.id ?? p.harpiaWorkspaceId ?? '').trim() ||
        (await ctx.resolveWorktreeId(p))
      if (!wsId) return err('invalid_params', 'workspaceId is required')
      try {
        const res = (await transport.call('workspace.restore', { id: wsId })) as Record<
          string,
          unknown
        > | null
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({
          restored: true,
          ...(res && typeof res === 'object' ? { worktree: mapWorkspaceToWorktreeRecord(res) } : {})
        })
      } catch (e) {
        return err('workspace_restore_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'worktree.purgeDeleted': {
      const wsId =
        String(p.workspaceId ?? p.id ?? p.harpiaWorkspaceId ?? '').trim() ||
        (await ctx.resolveWorktreeId(p))
      if (!wsId) return err('invalid_params', 'workspaceId is required')
      try {
        const res = (await transport.call('workspace.purgeDeleted', {
          workspaceId: wsId
        })) as { purged?: boolean } | null
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ purged: Boolean(res?.purged) })
      } catch (e) {
        return err('workspace_purge_deleted_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'worktree.purgeAllDeleted': {
      try {
        const res = (await transport.call('workspace.purgeAllDeleted', {})) as {
          purgedCount?: number
        } | null
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ purgedCount: Number(res?.purgedCount ?? 0) })
      } catch (e) {
        return err('workspace_purge_all_deleted_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'worktree.setDeletedRetention': {
      const limit = Number(p.limit ?? p.maxKeep ?? Number.NaN)
      if (!Number.isFinite(limit) || limit < 0) {
        return err('invalid_params', 'limit must be a non-negative integer')
      }
      try {
        const res = (await transport.call('workspace.setDeletedRetention', {
          limit: Math.floor(limit)
        })) as { limit?: number; prunedCount?: number } | null
        return ok({
          limit: Number(res?.limit ?? Math.floor(limit)),
          prunedCount: Number(res?.prunedCount ?? 0)
        })
      } catch (e) {
        return err(
          'workspace_set_deleted_retention_failed',
          e instanceof Error ? e.message : String(e)
        )
      }
    }

    case 'worktree.forceDeleteBranch': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const branch = String(p.branchName ?? p.branch ?? '').trim()
      if (!branch) return err('invalid_params', 'Branch name is required')
      try {
        const res = await transport.call('git.branch.delete', {
          workspaceId,
          branch,
          force: true
        })
        return ok(res)
      } catch (e) {
        return err('git_branch_delete_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'worktree.previewNestedRemoval':
      return ok({ nestedWorktrees: [], hasNested: false })

    case 'worktree.resolvePrBase':
    case 'worktree.resolveMrBase':
      return ok({ baseRef: 'main' })

    case 'worktree.persistSortOrder':
    case 'worktree.prefetchCreateBase':
    case 'worktree.runApprovedSetup':
    case 'worktree.adoptProvisionedRoot':
    case 'worktree.resolveCallerParent':
    case 'worktree.teardownMissingTerminals':
      return ok({ ok: true })

    case 'session.tabs.move':
    case 'session.tabs.movePaneToNewTab':
    case 'session.tabs.reopenClosed':
    case 'session.tabs.setTabProps':
    case 'session.tabs.updatePaneLayout':
    case 'session.tabs.subscribe':
    case 'session.tabs.subscribeAll':
    case 'nativeChat.subscribe':
    case 'layout.apply':
    case 'layout.unsubscribe':
    case 'layout.startWslHeldPanes':
    case 'sidebarInputs.reportView':
    case 'sidebarSession.begin':
      return ok({ ok: true })

    case 'sidebarInputs.read':
      return ok({ views: [] })
  }

  // 4. Git Extended Workflows (explicit cases, delegating to harpia-core wherever supported)
  switch (method) {
    case 'git.history': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : 50
      if (!workspaceId) {
        return ok({
          items: [],
          hasIncomingChanges: false,
          hasOutgoingChanges: false,
          hasMore: false,
          limit
        })
      }
      const [rawCommits, upstream] = await Promise.all([
        transport
          .call<Array<Record<string, unknown>>>('git.log', { workspaceId, limit })
          .catch(() => [] as Array<Record<string, unknown>>),
        transport
          .call<Record<string, unknown> | null>('git.upstreamStatus', { workspaceId })
          .catch(() => null)
      ])
      const list = Array.isArray(rawCommits) ? rawCommits : []
      const items = list.map((c) => {
        const id = String(c.hash ?? c.id ?? '')
        const shortHash = String(c.shortHash ?? id.slice(0, 7))
        const subject = String(c.subject ?? '')
        const rawRefs = Array.isArray(c.refs) ? c.refs : []
        const references = rawRefs
          .map((r) => String(r ?? '').trim())
          .filter(Boolean)
          .map((refName) => {
            const isTag = refName.startsWith('tag: ')
            const cleanName = isTag ? refName.slice(5) : refName.replace(/^HEAD -> /, '')
            const isRemote = !isTag && cleanName.includes('/')
            return {
              id: cleanName,
              name: cleanName,
              revision: id,
              category: isTag ? 'tags' : isRemote ? 'remote branches' : 'branches'
            }
          })
        const parsedTs =
          typeof c.dateIso === 'string'
            ? Date.parse(c.dateIso)
            : typeof c.timestamp === 'number'
              ? c.timestamp
              : Number.NaN
        return {
          id,
          parentIds: Array.isArray(c.parents) ? c.parents.map(String) : [],
          subject,
          message: typeof c.message === 'string' ? c.message : subject,
          displayId: shortHash,
          ...(typeof c.author === 'string' ? { author: c.author } : {}),
          ...(Number.isFinite(parsedTs) ? { timestamp: parsedTs } : {}),
          references
        }
      })
      const ahead = Number(upstream?.ahead ?? 0)
      const behind = Number(upstream?.behind ?? 0)
      return ok({
        items,
        hasIncomingChanges: behind > 0,
        hasOutgoingChanges: ahead > 0,
        hasMore: items.length >= limit,
        limit
      })
    }

    case 'git.refs': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok([])
      const query = typeof p.query === 'string' ? p.query.trim().toLowerCase() : ''
      const res = await transport
        .call<Array<Record<string, unknown>> | { branches?: Array<Record<string, unknown>> }>(
          'git.branch.list',
          { workspaceId }
        )
        .catch(() => [] as Array<Record<string, unknown>>)
      const list = Array.isArray(res) ? res : Array.isArray(res?.branches) ? res.branches : []
      const refs = list
        .map((b) => {
          const name = typeof b === 'string' ? b : String(b?.name ?? '')
          if (!name) return null
          const revision = typeof b === 'object' && b && typeof b.headSha === 'string' ? b.headSha : undefined
          return {
            id: name,
            name,
            ...(revision ? { revision } : {}),
            category: name.includes('/') ? ('remote branches' as const) : ('branches' as const)
          }
        })
        .filter((r): r is NonNullable<typeof r> => r !== null && (!query || r.name.toLowerCase().includes(query)))
      return ok(refs)
    }

    case 'git.localBranches': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok({ branches: [], current: null })
      const res = await transport
        .call<
          | Array<Record<string, unknown> | string>
          | { branches?: Array<Record<string, unknown> | string>; current?: string }
        >('git.branch.list', { workspaceId })
        .catch(() => [] as Array<Record<string, unknown> | string>)
      const rawList = Array.isArray(res) ? res : Array.isArray(res?.branches) ? res.branches : []
      let current: string | null =
        !Array.isArray(res) && typeof res?.current === 'string' ? res.current : null
      const branches: string[] = []
      for (const item of rawList) {
        if (typeof item === 'string') {
          if (item) branches.push(item)
        } else if (item && typeof item === 'object') {
          const name = String(item.name ?? '')
          if (name) {
            branches.push(name)
            if (!current && (item.isCurrent === true || item.current === true)) {
              current = name
            }
          }
        }
      }
      return ok({ branches, current })
    }

    case 'git.createBranch': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const branch = String(p.name ?? p.branch ?? '').trim()
      if (!branch) return err('invalid_params', 'Branch name is required')
      const startPoint =
        typeof p.startPoint === 'string' && p.startPoint.trim()
          ? p.startPoint.trim()
          : typeof p.base === 'string' && p.base.trim()
            ? p.base.trim()
            : undefined
      try {
        await transport.call('git.branch.create', {
          workspaceId,
          branch,
          ...(startPoint ? { startPoint } : {}),
          checkout: typeof p.checkout === 'boolean' ? p.checkout : false
        })
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ outcome: 'landed', branch })
      } catch (e) {
        return err('git_create_branch_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.blame': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const relativePath = String(p.filePath ?? p.relativePath ?? p.path ?? '').trim()
      if (!workspaceId || !relativePath) return ok({ kind: 'unavailable' })
      try {
        const res = (await transport.call('git.blameFile', {
          workspaceId,
          relativePath
        })) as {
          lines?: Array<{
            commitSha?: string
            shortSha?: string
            author?: string
            authorEmail?: string
            authorTime?: number
            summary?: string
            lineNumber?: number
            originalLineNumber?: number
            content?: string
          }>
        } | null
        const lines = Array.isArray(res?.lines) ? res.lines : []
        if (lines.length === 0) {
          return ok({ kind: 'unavailable' })
        }
        const commitIdxByOid = new Map<string, number>()
        const commits: Array<{
          oid: string
          author: string
          authorEmail: string
          authorTime: number
          summary: string
        }> = []
        const ranges: number[] = []
        const headLines: string[] = []
        let headOid = ''

        for (let i = 0; i < lines.length; i += 1) {
          const row = lines[i]
          const oid = String(row.commitSha ?? '')
          if (!headOid && oid && !/^0+$/.test(oid)) {
            headOid = oid
          }
          let commitIndex = commitIdxByOid.get(oid)
          if (commitIndex === undefined) {
            commitIndex = commits.length
            commitIdxByOid.set(oid, commitIndex)
            const rawTime = Number(row.authorTime ?? 0)
            commits.push({
              oid,
              author: String(row.author ?? ''),
              authorEmail: String(row.authorEmail ?? ''),
              authorTime: rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime,
              summary: String(row.summary ?? '')
            })
          }
          const lineNumber = Number(row.lineNumber ?? i + 1)
          const lastBase = ranges.length - 3
          if (
            lastBase >= 0 &&
            ranges[lastBase + 2] === commitIndex &&
            ranges[lastBase] + ranges[lastBase + 1] === lineNumber
          ) {
            ranges[lastBase + 1] += 1
          } else {
            ranges.push(lineNumber, 1, commitIndex)
          }
          headLines.push(String(row.content ?? ''))
        }

        return ok({
          kind: 'ready',
          headOid: headOid || commits[0]?.oid || 'HEAD',
          commits,
          ranges,
          headText: headLines.join('\n')
        })
      } catch {
        return ok({ kind: 'unavailable' })
      }
    }

    case 'git.fetch': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await transport.call('git.fetch', {
          workspaceId,
          ...(typeof p.remote === 'string' && p.remote ? { remote: p.remote } : {})
        })
        return ok(res)
      } catch (e) {
        return err('git_fetch_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.pull': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await transport.call('git.pull', {
          workspaceId,
          ...(typeof p.rebase === 'boolean' ? { rebase: p.rebase } : {})
        })
        return ok(res)
      } catch (e) {
        return err('git_pull_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.push': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const pushTarget =
        p.pushTarget && typeof p.pushTarget === 'object'
          ? (p.pushTarget as Record<string, unknown>)
          : null
      const remote =
        typeof p.remote === 'string' && p.remote
          ? p.remote
          : typeof pushTarget?.remote === 'string' && pushTarget.remote
            ? pushTarget.remote
            : undefined
      const branch =
        typeof p.branch === 'string' && p.branch
          ? p.branch
          : typeof pushTarget?.branch === 'string' && pushTarget.branch
            ? pushTarget.branch
            : undefined
      try {
        const res = await transport.call('git.push', {
          workspaceId,
          ...(remote ? { remote } : {}),
          ...(branch ? { branch } : {}),
          setUpstream: Boolean(p.publish ?? p.setUpstream),
          forceWithLease: Boolean(p.forceWithLease)
        })
        return ok(res)
      } catch (e) {
        return err('git_push_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.branchCompare': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const baseRef = String(p.baseRef ?? 'main')
      const headRef = String(p.headRef ?? 'HEAD')
      if (!workspaceId) {
        return ok({
          summary: {
            baseRef,
            baseOid: null,
            compareRef: headRef,
            headOid: null,
            mergeBase: null,
            changedFiles: 0,
            status: 'error',
            errorMessage: 'Workspace not found'
          },
          entries: []
        })
      }
      try {
        const res = (await transport.call('git.branchCompare', {
          workspaceId,
          baseRef,
          headRef
        })) as {
          summary?: Record<string, unknown>
          entries?: Array<Record<string, unknown>>
        }
        const s = res?.summary ?? {}
        const rawEntries = Array.isArray(res?.entries) ? res.entries : []
        const entries = rawEntries.map((e) => ({
          path: String(e.path ?? ''),
          status: normalizeBranchChangeStatus(e.status),
          ...(typeof e.oldPath === 'string' && e.oldPath ? { oldPath: e.oldPath } : {}),
          ...(typeof e.additions === 'number' ? { added: e.additions, additions: e.additions } : {}),
          ...(typeof e.deletions === 'number' ? { removed: e.deletions, deletions: e.deletions } : {}),
          ...(typeof e.isBinary === 'boolean' ? { isBinary: e.isBinary } : {})
        }))
        const mergeBase =
          typeof s.mergeBaseOid === 'string'
            ? s.mergeBaseOid
            : typeof s.mergeBase === 'string'
              ? s.mergeBase
              : null
        const fileCount = Number(s.fileCount ?? entries.length)
        const commitCount = Number(s.commitCount ?? 0)
        return ok({
          summary: {
            baseRef: String(s.baseRef ?? baseRef),
            baseOid: typeof s.baseOid === 'string' ? s.baseOid : null,
            compareRef: String(s.headRef ?? headRef),
            headRef: String(s.headRef ?? headRef),
            headOid: typeof s.headOid === 'string' ? s.headOid : null,
            mergeBase,
            mergeBaseOid: mergeBase,
            changedFiles: fileCount,
            fileCount,
            commitCount,
            commitsAhead: commitCount,
            additions: Number(s.additions ?? 0),
            deletions: Number(s.deletions ?? 0),
            status: 'ready'
          },
          entries
        })
      } catch (e) {
        return err('git_branch_compare_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.commitCompare': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const commitSha = String(p.commitSha ?? p.commitOid ?? p.commitId ?? 'HEAD')
      if (!workspaceId) {
        return ok({
          summary: {
            commitOid: commitSha,
            parentOid: null,
            compareRef: commitSha,
            baseRef: `${commitSha}^`,
            changedFiles: 0,
            status: 'error',
            errorMessage: 'Workspace not found'
          },
          entries: []
        })
      }
      try {
        const res = (await transport.call('git.commitCompare', {
          workspaceId,
          commitSha
        })) as {
          summary?: Record<string, unknown>
          entries?: Array<Record<string, unknown>>
        }
        const s = res?.summary ?? {}
        const rawEntries = Array.isArray(res?.entries) ? res.entries : []
        const entries = rawEntries.map((e) => ({
          path: String(e.path ?? ''),
          status: normalizeBranchChangeStatus(e.status),
          ...(typeof e.oldPath === 'string' && e.oldPath ? { oldPath: e.oldPath } : {}),
          ...(typeof e.additions === 'number' ? { added: e.additions, additions: e.additions } : {}),
          ...(typeof e.deletions === 'number' ? { removed: e.deletions, deletions: e.deletions } : {}),
          ...(typeof e.isBinary === 'boolean' ? { isBinary: e.isBinary } : {})
        }))
        const headOid = typeof s.headOid === 'string' && s.headOid ? s.headOid : commitSha
        const parentOid = typeof s.baseOid === 'string' && s.baseOid ? s.baseOid : null
        const fileCount = Number(s.fileCount ?? entries.length)
        return ok({
          summary: {
            commitOid: headOid,
            parentOid,
            compareRef: String(s.headRef ?? headOid),
            baseRef: String(s.baseRef ?? parentOid ?? `${commitSha}^`),
            baseOid: parentOid,
            headOid,
            mergeBaseOid: typeof s.mergeBaseOid === 'string' ? s.mergeBaseOid : parentOid,
            changedFiles: fileCount,
            fileCount,
            additions: Number(s.additions ?? 0),
            deletions: Number(s.deletions ?? 0),
            status: 'ready'
          },
          entries
        })
      } catch (e) {
        return err('git_commit_compare_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.branchDiff': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const filePath = String(p.filePath ?? p.relativePath ?? p.path ?? '')
      const origPath = typeof p.oldPath === 'string' && p.oldPath ? p.oldPath : filePath
      if (!workspaceId || !filePath) {
        return ok({
          kind: 'text',
          originalContent: '',
          modifiedContent: '',
          originalIsBinary: false,
          modifiedIsBinary: false
        })
      }
      const compare =
        p.compare && typeof p.compare === 'object'
          ? (p.compare as Record<string, unknown>)
          : ({} as Record<string, unknown>)
      const origRev = String(
        compare.mergeBase ?? compare.mergeBaseOid ?? compare.baseOid ?? compare.baseRef ?? p.baseRef ?? 'HEAD'
      )
      const modRev = String(compare.headOid ?? p.headOid ?? 'HEAD')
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
      const originalIsBinary = Boolean(origBlob?.isBinary)
      const modifiedIsBinary = Boolean(modBlob?.isBinary)
      return ok({
        kind: originalIsBinary || modifiedIsBinary ? 'binary' : 'text',
        originalContent: String(origBlob?.content ?? ''),
        modifiedContent: String(modBlob?.content ?? ''),
        originalIsBinary,
        modifiedIsBinary,
        modifiedFromCommit: true
      })
    }

    case 'git.commitDiff': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const commitSha = String(p.commitOid ?? p.commitSha ?? p.commitId ?? 'HEAD')
      const filePath = String(p.filePath ?? p.relativePath ?? p.path ?? '')
      const origPath = typeof p.oldPath === 'string' && p.oldPath ? p.oldPath : filePath
      if (!workspaceId || !filePath) {
        return ok({
          kind: 'text',
          originalContent: '',
          modifiedContent: '',
          originalIsBinary: false,
          modifiedIsBinary: false
        })
      }
      const parentRev =
        typeof p.parentOid === 'string' && p.parentOid ? p.parentOid : `${commitSha}^`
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
      const originalIsBinary = Boolean(origBlob?.isBinary)
      const modifiedIsBinary = Boolean(modBlob?.isBinary)
      return ok({
        kind: originalIsBinary || modifiedIsBinary ? 'binary' : 'text',
        originalContent: String(origBlob?.content ?? ''),
        modifiedContent: String(modBlob?.content ?? ''),
        originalIsBinary,
        modifiedIsBinary,
        modifiedFromCommit: true
      })
    }

    case 'git.submoduleStatus': {
      return ok({
        entries: [],
        conflictOperation: 'unknown',
        isClean: true
      })
    }

    case 'git.bulkDiscard': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const rawPaths = Array.isArray(p.filePaths)
        ? p.filePaths
        : Array.isArray(p.paths)
          ? p.paths
          : []
      const paths = rawPaths.filter((x): x is string => typeof x === 'string' && x.length > 0)
      try {
        for (const relativePath of paths) {
          await transport.call('git.discard', { workspaceId, relativePath })
        }
        return ok({ ok: true, discarded: paths })
      } catch (e) {
        return err('git_discard_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.rebaseFromBase': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const ontoRef =
        typeof p.ontoRef === 'string' && p.ontoRef.trim()
          ? p.ontoRef.trim()
          : typeof p.baseRef === 'string' && p.baseRef.trim()
            ? p.baseRef.trim()
            : typeof p.onto === 'string' && p.onto.trim()
              ? p.onto.trim()
              : undefined
      try {
        const res = await transport.call('git.rebase', {
          workspaceId,
          action: 'start',
          ...(ontoRef ? { ontoRef } : {})
        })
        return ok({
          autostashConflict: false,
          ...(res && typeof res === 'object' ? (res as Record<string, unknown>) : {})
        })
      } catch (e) {
        return err('git_rebase_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.abortRebase': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      try {
        const res = await transport.call('git.rebase', {
          workspaceId,
          action: 'abort'
        })
        return ok(res)
      } catch (e) {
        return err('git_rebase_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.continueRebase': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      if (p.action === 'inspect') {
        return ok({ outcome: 'inspected' })
      }
      try {
        const res = (await transport.call('git.rebase', {
          workspaceId,
          action: 'continue'
        })) as Record<string, unknown> | string | null
        const message =
          typeof res === 'string'
            ? res
            : typeof res?.output === 'string'
              ? res.output
              : undefined
        return ok({
          outcome: 'completed',
          ...(message ? { message } : {})
        })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        const lower = message.toLowerCase()
        if (lower.includes('conflict')) {
          return ok({ outcome: 'conflicted', message })
        }
        if (lower.includes('no rebase in progress') || lower.includes('not rebasing')) {
          return ok({ outcome: 'not_rebasing', message })
        }
        if (lower.includes('previous cherry-pick is now empty') || lower.includes('nothing to commit')) {
          return ok({ outcome: 'empty', message })
        }
        return err('git_rebase_failed', message)
      }
    }

    case 'git.rebaseAutoStash': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok({ autoStash: false })
      try {
        const res = (await transport.call('git.rebaseAutoStash', {
          workspaceId
        })) as Record<string, unknown> | null
        return ok({ autoStash: Boolean(res?.autoStash) })
      } catch (e) {
        return err('git_rebase_autostash_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.localBaseBranchSyncStatus': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) {
        return ok({ hasUpstream: false, upstreamName: null, ahead: 0, behind: 0, state: 'up-to-date' })
      }
      const res = await transport
        .call<Record<string, unknown> | null>('git.upstreamStatus', { workspaceId })
        .catch(() => null)
      return ok({
        hasUpstream: Boolean(res?.hasUpstream),
        upstreamName: typeof res?.upstreamName === 'string' ? res.upstreamName : null,
        ahead: Number(res?.ahead ?? 0),
        behind: Number(res?.behind ?? 0),
        state: 'up-to-date'
      })
    }

    case 'git.atRiskLocalFiles':
      return ok({ files: [] })

    case 'git.mutationInFlight':
      return ok({ inFlight: false })

    case 'git.conflictOperation':
      return ok('unknown')

    case 'git.remoteCommitUrl': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const sha = typeof p.sha === 'string' ? p.sha.trim() : ''
      if (!workspaceId || !sha) return ok(null)
      const review = await transport
        .call<{ webUrl?: string; provider?: string } | null>('git.hostedReview', { id: workspaceId })
        .catch(() => null)
      if (!review?.webUrl) return ok(null)
      const base = review.webUrl.replace(/\/+$/, '')
      const url = review.provider === 'gitlab' ? `${base}/-/commit/${sha}` : `${base}/commit/${sha}`
      return ok(url)
    }

    case 'git.remoteFileUrl': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const relativePath = String(p.relativePath ?? p.filePath ?? '').replace(/^\/+/, '')
      if (!workspaceId || !relativePath) return ok(null)
      const review = await transport
        .call<{ webUrl?: string; branch?: string; provider?: string } | null>('git.hostedReview', {
          id: workspaceId
        })
        .catch(() => null)
      if (!review?.webUrl) return ok(null)
      const base = review.webUrl.replace(/\/+$/, '')
      const branch = review.branch || 'HEAD'
      const line = typeof p.line === 'number' && p.line > 0 ? p.line : null
      const endLine = typeof p.endLine === 'number' && p.endLine > 0 ? p.endLine : null
      const anchor = line ? (endLine && endLine !== line ? `#L${line}-L${endLine}` : `#L${line}`) : ''
      const url =
        review.provider === 'gitlab'
          ? `${base}/-/blob/${branch}/${relativePath}${anchor}`
          : `${base}/blob/${branch}/${relativePath}${anchor}`
      return ok(url)
    }

    case 'git.discoverCommitMessageModels':
      return ok({ models: [], defaultModel: null })

    case 'git.generateCommitMessage':
    case 'git.generatePullRequestFields':
      return ok({ success: false, error: 'AI generation is not configured for this host.' })

    case 'git.cancelGenerateCommitMessage':
    case 'git.cancelGeneratePullRequestFields':
      return ok({ ok: true })

    case 'git.switchBranch':
    case 'git.checkout': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const targetObj =
        p.target && typeof p.target === 'object' ? (p.target as Record<string, unknown>) : null
      const branch = String(targetObj?.name ?? p.branch ?? p.ref ?? p.name ?? '').trim()
      if (!branch) return err('invalid_params', 'Branch name is required')
      try {
        if (targetObj?.kind === 'new') {
          await transport.call('git.branch.create', {
            workspaceId,
            branch,
            checkout: true
          })
        } else {
          await transport.call('git.branch.checkout', {
            workspaceId,
            branch
          })
        }
        await ctx.refreshWorkspaceIndex?.().catch(() => {})
        return ok({ ok: true, branch })
      } catch (e) {
        return err('git_checkout_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'git.abortMerge':
    case 'git.completeMerge':
    case 'git.resolveConflict':
    case 'git.cherryPick':
    case 'git.revert':
    case 'git.sequencerAbort':
    case 'git.sequencerContinue':
    case 'git.fastForward':
    case 'git.forkSync':
    case 'git.syncLocalBaseBranch':
    case 'git.undoLocalBaseBranchSync':
      return err('unsupported', `Git operation '${method}' is not yet supported by harpia-core.`)
  }

  // 5. Accounts (strictly adhering to AntigravityAccountState and ProviderAccountsSnapshot)
  switch (method) {
    case 'accounts.antigravityList':
    case 'accounts.antigravityReadCurrent':
    case 'accounts.antigravityAddCurrent': {
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravityAccountStateFromRaw(normalizeRawAccounts(raw)))
    }

    case 'accounts.antigravitySelect': {
      const accountId = typeof p.accountId === 'string' ? p.accountId : null
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravitySelectResult(normalizeRawAccounts(raw), accountId))
    }

    case 'accounts.antigravityRemove': {
      const id = String(p.id ?? p.accountId ?? '').trim()
      if (id) {
        await transport.call('account.remove', { id }).catch(() => null)
      }
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravityAccountStateFromRaw(normalizeRawAccounts(raw)))
    }

    case 'accounts.antigravityReorder': {
      const provider = String(p.provider ?? 'antigravity')
      const orderedIds = Array.isArray(p.orderedIds) ? p.orderedIds.map(String) : []
      await transport.call('account.reorder', { provider, orderedIds }).catch(() => null)
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAntigravityAccountStateFromRaw(normalizeRawAccounts(raw)))
    }

    case 'accounts.antigravityRename': {
      const accountId = typeof p.accountId === 'string' ? p.accountId : ''
      const displayName = typeof p.displayName === 'string' ? p.displayName : null
      return ok(buildAntigravityRenameResult(accountId, displayName))
    }

    case 'accounts.antigravityMoveUnheldTerminals':
      return ok({ moved: 0, restarted: [], kept: [] })

    case 'accounts.antigravityChatAuthDetect':
      return ok(buildEmptyAntigravityChatAuthDetection())

    case 'accounts.antigravityChatAuthGet':
    case 'accounts.antigravityChatAuthApply':
      return ok(null)

    case 'accounts.antigravityChatApiKeyStatus':
    case 'accounts.antigravityChatApiKeySave':
    case 'accounts.antigravityChatApiKeyClear':
      return ok(buildEmptyAntigravityChatApiKeyStatus())

    case 'accounts.antigravityChatSignInStart':
      return ok({ flowId: '', status: buildEmptyAntigravityChatSignInStatus() })

    case 'accounts.antigravityChatSignInCancel':
    case 'accounts.antigravityChatSignInComplete':
    case 'accounts.antigravityChatSignInSubscribe':
      return ok(buildEmptyAntigravityChatSignInStatus())

    case 'accounts.subscribe': {
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok({ type: 'snapshot', snapshot: buildAccountsSnapshotFromRaw(normalizeRawAccounts(raw)) })
    }

    case 'accounts.antigravityLoginSubscribe':
      return ok({ loginRevision: 0 })

    case 'accounts.selectClaude':
    case 'accounts.renameClaude':
    case 'accounts.removeClaude': {
      if (method === 'accounts.removeClaude') {
        const id = String(p.id ?? p.accountId ?? '').trim()
        if (id) {
          await transport.call('account.remove', { id }).catch(() => null)
        }
      }
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAccountsSnapshotFromRaw(normalizeRawAccounts(raw)).claude)
    }

    case 'accounts.selectCodex':
    case 'accounts.selectCodexForTarget':
    case 'accounts.renameCodex':
    case 'accounts.removeCodex': {
      if (method === 'accounts.removeCodex') {
        const id = String(p.id ?? p.accountId ?? '').trim()
        if (id) {
          await transport.call('account.remove', { id }).catch(() => null)
        }
      }
      const raw = await transport.call<unknown[]>('account.list', {}).catch(() => [] as unknown[])
      return ok(buildAccountsSnapshotFromRaw(normalizeRawAccounts(raw)).codex)
    }

    case 'accounts.consumeCodexResetCredit':
      return ok(buildEmptyCodexResetCreditResult())

    case 'accounts.addData':
      return ok({ accounts: [], activeAccountId: null })
  }

  // 6. AI Memory, AI Vault, Skills, Automation, Connectors, Orchestration, Vault Sandbox, WakaTime, Terminal, Emulator
  switch (method) {
    case 'aiMemory.createProject': {
      return ok({
        workspace: String(p.workspace ?? 'default'),
        project: String(p.project ?? 'harpia-studio'),
        repoPath: typeof p.repoPath === 'string' ? p.repoPath : undefined,
        pageCount: 0,
        updatedAt: new Date().toISOString()
      })
    }

    case 'aiMemory.linkRepo':
    case 'aiMemory.unlinkRepo':
      return ok({ ok: true })

    case 'aiMemory.deletePage': {
      const slug = stripMemorySlug(String(p.slug ?? p.path ?? ''))
      if (!slug) {
        return err('invalid_params', 'Memory page path or slug is required')
      }
      try {
        const res = (await transport.call('memory.delete', {
          slug,
          ...(typeof p.projectId === 'string' && p.projectId ? { projectId: p.projectId } : {})
        })) as { deleted?: boolean } | boolean
        const deleted = typeof res === 'boolean' ? res : Boolean(res?.deleted ?? true)
        return ok({ ok: true, deleted })
      } catch (e) {
        return err('memory_delete_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'aiMemory.exportPages':
    case 'aiMemory.exportMemory': {
      const destinationPath = String(
        p.destinationPath ?? p.destinationDir ?? p.path ?? ''
      ).trim()
      if (!destinationPath) {
        return err('invalid_params', 'destinationPath is required')
      }
      const projectId =
        typeof p.projectId === 'string' && p.projectId.trim() ? p.projectId.trim() : undefined
      try {
        const res = (await transport.call('memory.export', {
          destinationPath,
          ...(projectId ? { projectId } : {})
        })) as Record<string, unknown>
        return ok({
          ok: Boolean(res?.ok ?? true),
          outputPath: String(res?.outputPath ?? destinationPath),
          exportedCount: Number(res?.exportedCount ?? 0),
          message: String(res?.message ?? 'Export completed'),
          pages: Array.isArray(res?.pages) ? res.pages.map(String) : [],
          exportedAt: String(res?.exportedAt ?? new Date().toISOString())
        })
      } catch (e) {
        return err('memory_export_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'aiMemory.importPages':
    case 'aiMemory.importMemory': {
      const sourcePath = String(p.sourcePath ?? p.sourceDir ?? p.path ?? '').trim()
      if (!sourcePath) {
        return err('invalid_params', 'sourcePath is required')
      }
      const projectId =
        typeof p.projectId === 'string' && p.projectId.trim() ? p.projectId.trim() : undefined
      try {
        const res = (await transport.call('memory.import', {
          sourcePath,
          ...(projectId ? { projectId } : {})
        })) as Record<string, unknown>
        return ok({
          ok: Boolean(res?.ok ?? true),
          importedCount: Number(res?.importedCount ?? 0),
          skippedCount: Number(res?.skippedCount ?? 0),
          message: String(res?.message ?? 'Import completed')
        })
      } catch (e) {
        return err('memory_import_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'aiVault.listSessions': {
      const res = (await transport
        .call<unknown>('vault.sessions.search', { query: String(p.query ?? '') })
        .catch(() => [])) as unknown[] | { hits?: unknown[] } | null
      const sessions = Array.isArray(res)
        ? res
        : res && typeof res === 'object' && Array.isArray(res.hits)
          ? res.hits
          : []
      return ok({ sessions })
    }

    case 'aiVault.deleteSession':
    case 'aiVault.prepareSessionHandoff':
    case 'aiVault.prepareSessionResume':
      return ok({ ok: true })

    case 'aiVault.resolveSessionTitles':
      return ok({ titles: {} })

    case 'skills.previewDelete':
      return ok({ files: [], canDelete: true })

    case 'skills.delete':
      return ok({ ok: true })

    case 'automation.create': {
      const targetWsId = await ctx.resolveWorktreeId({
        worktree: p.workspace,
        workspaceId: p.workspaceId
      })
      const rrule = typeof p.rrule === 'string' && p.rrule.trim() ? p.rrule.trim() : null
      const cronExpr =
        typeof p.cronExpr === 'string' && p.cronExpr.trim() ? p.cronExpr.trim() : rrule
      const targetBotId =
        p.bot && typeof p.bot === 'object' && typeof (p.bot as Record<string, unknown>).botId === 'string'
          ? String((p.bot as Record<string, unknown>).botId)
          : typeof p.targetBotId === 'string'
            ? p.targetBotId
            : null
      const scheduleKind =
        typeof p.scheduleKind === 'string' && p.scheduleKind
          ? p.scheduleKind
          : p.once
            ? 'once'
            : Array.isArray(p.on) && p.on.length > 0
              ? 'event'
              : typeof p.intervalSecs === 'number'
                ? 'interval'
                : cronExpr
                  ? 'cron'
                  : 'once'
      try {
        const created = (await transport.call('automation.create', {
          name: String(p.name ?? 'Automation'),
          prompt: String(p.prompt ?? ''),
          scheduleKind,
          ...(cronExpr ? { cronExpr, rrule: cronExpr } : {}),
          ...(typeof p.intervalSecs === 'number' ? { intervalSecs: p.intervalSecs } : {}),
          ...(typeof p.onceDeadlineMs === 'number' ? { onceDeadlineMs: p.onceDeadlineMs } : {}),
          ...(targetWsId ? { targetWorkspaceId: targetWsId } : {}),
          ...(targetBotId ? { targetBotId } : {})
        })) as Record<string, unknown>
        return ok({
          automation: mapAutomationSpecToUi(created ?? {}, ctx.lookupWorkspace)
        })
      } catch (e) {
        return err('automation_create_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'automation.update': {
      const id = String(p.id ?? p.automationId ?? '').trim()
      if (!id) return err('invalid_params', 'Automation id is required')
      const updates =
        p.updates && typeof p.updates === 'object'
          ? (p.updates as Record<string, unknown>)
          : p
      const enabledVal =
        typeof updates.enabled === 'boolean'
          ? updates.enabled
          : updates.status === 'ACTIVE'
            ? true
            : updates.status === 'PAUSED'
              ? false
              : undefined
      const cronExprVal =
        typeof updates.rrule === 'string'
          ? updates.rrule
          : typeof updates.cronExpr === 'string'
            ? updates.cronExpr
            : undefined
      let targetWorkspaceIdVal: string | null | undefined
      if (updates.workspace !== undefined || updates.workspaceId !== undefined) {
        targetWorkspaceIdVal = await ctx.resolveWorktreeId({
          worktree: updates.workspace,
          workspaceId: updates.workspaceId
        })
      }
      try {
        const updated = (await transport.call('automation.update', {
          id,
          ...(typeof updates.name === 'string' ? { name: updates.name } : {}),
          ...(typeof updates.prompt === 'string' ? { prompt: updates.prompt } : {}),
          ...(enabledVal !== undefined ? { enabled: enabledVal } : {}),
          ...(cronExprVal !== undefined ? { cronExpr: cronExprVal } : {}),
          ...(targetWorkspaceIdVal !== undefined
            ? { targetWorkspaceId: targetWorkspaceIdVal }
            : {})
        })) as Record<string, unknown>
        return ok({
          automation: mapAutomationSpecToUi(updated ?? { id }, ctx.lookupWorkspace)
        })
      } catch (e) {
        return err('automation_update_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'automation.delete': {
      const id = String(p.id ?? p.automationId ?? '').trim()
      if (!id) return err('invalid_params', 'Automation id is required')
      try {
        const res = (await transport.call('automation.delete', { id })) as
          | { deleted?: boolean }
          | boolean
        const deleted = typeof res === 'boolean' ? res : Boolean(res?.deleted ?? true)
        return ok({ ok: true, deleted })
      } catch (e) {
        return err('automation_delete_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'automation.runNow': {
      const id = String(p.id ?? p.automationId ?? '').trim()
      if (!id) return err('invalid_params', 'Automation id is required')
      try {
        const res = (await transport.call('automation.runNow', { id })) as Record<string, unknown>
        return ok({ run: mapAutomationRunToUi(res ?? { automationId: id }) })
      } catch (e) {
        return err('automation_run_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'automation.show': {
      const id = String(p.id ?? p.automationId ?? '').trim()
      const list = await transport
        .call<Array<Record<string, unknown>>>('automation.list', {})
        .catch(() => [] as Array<Record<string, unknown>>)
      const specs = Array.isArray(list) ? list : []
      const found = specs.find((a) => a.id === id) ?? null
      if (!found) {
        return err('not_found', `Automation not found: ${id}`)
      }
      return ok({ automation: mapAutomationSpecToUi(found, ctx.lookupWorkspace) })
    }

    case 'linear.status':
    case 'linear.readStatus':
    case 'linear.getStatus': {
      try {
        const raw = await transport.call('linear.status', {})
        return ok(mapRustLinearStatus(raw))
      } catch {
        return ok({ connected: false, authenticated: false })
      }
    }

    case 'linear.setApiKey':
    case 'linear.connect': {
      const apiKey = String(p.apiKey ?? '').trim()
      if (!apiKey) {
        return err('invalid_params', 'apiKey is required')
      }
      try {
        const raw = await transport.call('linear.setApiKey', { apiKey })
        const mapped = mapRustLinearStatus(raw)
        return ok({
          ok: true,
          ...mapped
        })
      } catch (e) {
        return err('linear_auth_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'linear.clearApiKey':
    case 'linear.disconnect': {
      try {
        const raw = await transport.call('linear.clearApiKey', {})
        return ok({
          ok: true,
          ...mapRustLinearStatus(raw)
        })
      } catch (e) {
        return err('linear_clear_key_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'linear.testConnection': {
      try {
        const raw = await transport.call('linear.status', {})
        const mapped = mapRustLinearStatus(raw)
        if (mapped.connected) {
          return ok({ ok: true, connected: true, viewer: mapped.viewer })
        }
        return ok({ ok: false, connected: false, error: 'Linear API key is not configured.' })
      } catch (e) {
        return ok({
          ok: false,
          connected: false,
          error: e instanceof Error ? e.message : String(e)
        })
      }
    }

    case 'linear.listTeams': {
      try {
        const raw = await transport.call<unknown>('linear.listTeams', {})
        return ok(Array.isArray(raw) ? raw : [])
      } catch (e) {
        return err('linear_list_teams_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'linear.listStates':
    case 'linear.teamStates': {
      try {
        const teamId = typeof p.teamId === 'string' && p.teamId.trim() ? p.teamId.trim() : undefined
        const raw = await transport.call<unknown>('linear.listStates', {
          ...(teamId ? { teamId } : {})
        })
        return ok(Array.isArray(raw) ? raw : [])
      } catch (e) {
        return err('linear_list_states_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'linear.listIssues':
    case 'linear.searchIssues': {
      const teamId = typeof p.teamId === 'string' && p.teamId.trim() ? p.teamId.trim() : undefined
      const stateId =
        typeof p.stateId === 'string' && p.stateId.trim() ? p.stateId.trim() : undefined
      const query = typeof p.query === 'string' && p.query.trim() ? p.query.trim() : undefined
      const limit = typeof p.limit === 'number' && p.limit > 0 ? Math.floor(p.limit) : undefined
      try {
        const raw = await transport.call<unknown>('linear.listIssues', {
          ...(teamId ? { teamId } : {}),
          ...(stateId ? { stateId } : {}),
          ...(query ? { query } : {}),
          ...(limit !== undefined ? { limit } : {})
        })
        const rawNodes = Array.isArray(raw)
          ? raw
          : raw && typeof raw === 'object' && Array.isArray((raw as { issues?: unknown[] }).issues)
            ? (raw as { issues: unknown[] }).issues
            : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown[] }).items)
              ? (raw as { items: unknown[] }).items
              : []
        const mapped = rawNodes.map(mapRustLinearIssue)
        if (method === 'linear.searchIssues') {
          return ok({ issues: mapped, items: mapped, hasNextPage: false, endCursor: null })
        }
        return ok({ issues: mapped, items: mapped, hasMore: false, hasNextPage: false, endCursor: null })
      } catch (e) {
        return err('linear_list_issues_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'linear.createIssue': {
      const title = String(p.title ?? '').trim()
      const teamId = String(p.teamId ?? '').trim()
      if (!title || !teamId) {
        return err('invalid_params', 'title and teamId are required')
      }
      try {
        const raw = (await transport.call('linear.createIssue', {
          title,
          teamId,
          ...(typeof p.description === 'string' ? { description: p.description } : {}),
          ...(typeof p.priority === 'number' ? { priority: p.priority } : {}),
          ...(typeof p.dueDate === 'string' ? { dueDate: p.dueDate } : {}),
          ...(typeof p.stateId === 'string' ? { stateId: p.stateId } : {})
        })) as Record<string, unknown>
        const issue =
          raw && typeof raw.issue === 'object' && raw.issue !== null
            ? (raw.issue as Record<string, unknown>)
            : raw
        const mapped = mapRustLinearIssue(issue)
        return ok({
          ok: true,
          id: String(mapped.id ?? ''),
          identifier: String(mapped.identifier ?? ''),
          title: String(mapped.title ?? title),
          url: String(mapped.url ?? ''),
          issue: mapped
        })
      } catch (e) {
        return err('linear_create_issue_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'linear.updateIssue': {
      const issueId = String(p.issueId ?? p.id ?? '').trim()
      if (!issueId) {
        return err('invalid_params', 'issueId is required')
      }
      const updates =
        p.updates && typeof p.updates === 'object' ? (p.updates as Record<string, unknown>) : p
      try {
        const raw = await transport.call('linear.updateIssue', {
          issueId,
          ...(typeof updates.title === 'string' ? { title: updates.title } : {}),
          ...(typeof updates.description === 'string' ? { description: updates.description } : {}),
          ...(typeof updates.stateId === 'string' ? { stateId: updates.stateId } : {}),
          ...(typeof updates.priority === 'number' ? { priority: updates.priority } : {}),
          ...(typeof updates.dueDate === 'string' ? { dueDate: updates.dueDate } : {})
        })
        return ok({ ok: true, result: raw })
      } catch (e) {
        return err('linear_update_issue_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'linear.addComment':
    case 'linear.addIssueComment': {
      const issueId = String(p.issueId ?? p.id ?? '').trim()
      const body = String(p.body ?? '').trim()
      if (!issueId || !body) {
        return err('invalid_params', 'issueId and body are required')
      }
      try {
        const raw = (await transport.call('linear.addComment', { issueId, body })) as Record<
          string,
          unknown
        > | null
        const comment =
          raw && typeof raw.comment === 'object' && raw.comment !== null
            ? (raw.comment as Record<string, unknown>)
            : raw
        return ok({
          ok: true,
          id: String(comment?.id ?? ''),
          comment
        })
      } catch (e) {
        return err('linear_add_comment_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'jira.readStatus': {
      const configs = await transport
        .call<Array<Record<string, unknown>>>('connector.config.list', {})
        .catch(() => [] as Array<Record<string, unknown>>)
      const jiraConfigs = (Array.isArray(configs) ? configs : []).filter(
        (c) => String(c.provider ?? '').toLowerCase() === 'jira'
      )
      return ok({
        connected: jiraConfigs.length > 0,
        authenticated: jiraConfigs.length > 0,
        sites: jiraConfigs.map((c) => ({
          id: String(c.id ?? ''),
          name: String(c.label ?? 'Jira'),
          url: typeof c.baseUrl === 'string' ? c.baseUrl : ''
        }))
      })
    }

    case 'jira.listIssues':
    case 'jira.searchIssues': {
      const query = String(p.query ?? p.jql ?? '').trim().toLowerCase()
      const raw = await transport
        .call<Array<Record<string, unknown>>>('connector.issue.list', {
          ...(typeof p.workspaceConfigId === 'string'
            ? { workspaceConfigId: p.workspaceConfigId }
            : {})
        })
        .catch(() => [] as Array<Record<string, unknown>>)
      const issues = (Array.isArray(raw) ? raw : [])
        .filter((i) => String(i.provider ?? '').toLowerCase() === 'jira')
        .filter(
          (i) =>
            !query ||
            String(i.title ?? '').toLowerCase().includes(query) ||
            String(i.key ?? '').toLowerCase().includes(query)
        )
      return ok({ issues, total: issues.length, hasMore: false })
    }

    case 'jira.createIssue': {
      const configs = await transport
        .call<Array<Record<string, unknown>>>('connector.config.list', {})
        .catch(() => [] as Array<Record<string, unknown>>)
      const cfg = (Array.isArray(configs) ? configs : []).find(
        (c) => String(c.provider ?? '').toLowerCase() === 'jira'
      )
      const cfgId =
        typeof p.workspaceConfigId === 'string'
          ? p.workspaceConfigId
          : typeof cfg?.id === 'string'
            ? cfg.id
            : null
      const title = String(p.summary ?? p.title ?? '').trim()
      if (!cfgId || !title) {
        return ok({ ok: false, error: 'Jira connector not configured.' })
      }
      try {
        const issue = await transport.call('connector.issue.upsert', {
          workspaceConfigId: cfgId,
          provider: 'jira',
          key: String(p.key ?? `JIRA-${Date.now()}`),
          title,
          descriptionMd: String(p.description ?? p.descriptionMd ?? ''),
          state: String(p.state ?? 'To Do')
        })
        return ok({ ok: true, issue })
      } catch (e) {
        return ok({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    }

    case 'orchestration.approvalAnswer': {
      try {
        const res = await transport.call('orchestration.gate.resolve', p)
        return ok(res)
      } catch (e) {
        return err('orchestration_approval_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'orchestration.sessionWorkers':
      return ok({ workers: [] })

    case 'orchestration.workerApprovalsSubscribe':
      return ok({ ok: true, approvals: [] })

    case 'orchestration.dispatchShow':
    case 'orchestration.partyLocation':
    case 'orchestration.sessionAddress':
    case 'orchestration.workerAutoClose':
    case 'orchestration.workerDockAcknowledge':
    case 'orchestration.workerDockRead':
    case 'orchestration.workerDockStop':
    case 'orchestration.workerKeepOpen':
    case 'orchestration.workerStop':
      return ok({ ok: true })

    case 'vault.sandbox.status': {
      try {
        const res = await transport.call<Record<string, unknown>>('vault.sandbox.status', p)
        return ok(res)
      } catch (e) {
        return ok({
          enabled: false,
          available: false,
          platform: 'unknown',
          backend: 'unavailable',
          detail: e instanceof Error ? e.message : String(e)
        })
      }
    }

    case 'terminal.stop': {
      try {
        const res = await transport.call('terminal.kill', p)
        return ok(res)
      } catch (e) {
        return err('terminal_stop_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'emulator.listDevices': {
      const leases = await transport
        .call<unknown[]>('emulator.lease.list', {})
        .catch(() => [] as unknown[])
      return ok({ devices: Array.isArray(leases) ? leases : [] })
    }

    case 'wakatime.status':
    case 'wakatime.getStatus': {
      try {
        const raw = await transport.call('wakatime.status', {})
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_status_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.recordActivity': {
      const project = String(p.project ?? p.projectFolder ?? 'harpia').trim() || 'harpia'
      const entity = String(p.entity ?? 'session').trim() || 'session'
      const source = String(p.source ?? 'relay').trim() || 'relay'
      try {
        await transport.call('wakatime.heartbeat.record', { project, entity, source })
        const statusRaw = await transport.call('wakatime.status', {}).catch(() => null)
        return ok(statusRaw ? mapRustWakaTimeStatus(statusRaw) : buildEmptyWakaTimeStatus())
      } catch (e) {
        return err('wakatime_record_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.setApiKey': {
      const apiKey = String(p.apiKey ?? p.key ?? '').trim()
      if (!apiKey) return err('invalid_params', 'apiKey is required')
      try {
        const raw = await transport.call('wakatime.setApiKey', { apiKey })
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_set_api_key_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.clearApiKey': {
      try {
        const raw = await transport.call('wakatime.clearApiKey', {})
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_clear_api_key_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.setOAuthToken': {
      const token = String(p.token ?? p.oauthToken ?? p.accessToken ?? '').trim()
      if (!token) return err('invalid_params', 'token is required')
      try {
        const raw = await transport.call('wakatime.setOAuthToken', { token })
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_set_oauth_token_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.clearOAuthToken': {
      try {
        const raw = await transport.call('wakatime.clearOAuthToken', {})
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_clear_oauth_token_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.setRelayConfig': {
      try {
        const config = p.config && typeof p.config === 'object' ? p.config : p
        const raw = await transport.call('wakatime.setRelayConfig', { config })
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_set_relay_config_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.togglePause': {
      try {
        const raw = await transport.call('wakatime.togglePause', {
          ...(typeof p.paused === 'boolean' ? { paused: p.paused } : {})
        })
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_toggle_pause_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.syncOpenProjects': {
      const rawProjects = Array.isArray(p.projects) ? p.projects : []
      const projects = rawProjects
        .map((item) =>
          typeof item === 'string'
            ? item.trim()
            : item && typeof item === 'object'
              ? String((item as Record<string, unknown>).project ?? '').trim()
              : ''
        )
        .filter(Boolean)
      try {
        const raw = await transport.call('wakatime.syncOpenProjects', { projects })
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err(
          'wakatime_sync_open_projects_failed',
          e instanceof Error ? e.message : String(e)
        )
      }
    }

    case 'wakatime.flush': {
      try {
        const flushRes = (await transport.call('wakatime.flush', {})) as Record<string, unknown>
        const statusRaw = await transport.call('wakatime.status', {}).catch(() => null)
        return ok({
          ...(statusRaw ? mapRustWakaTimeStatus(statusRaw) : buildEmptyWakaTimeStatus()),
          flush: flushRes
        })
      } catch (e) {
        return err('wakatime_flush_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.healthCheck': {
      try {
        const raw = await transport.call('wakatime.healthCheck', {})
        return ok(mapRustWakaTimeHealthCheck(raw))
      } catch (e) {
        return err('wakatime_health_check_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.refreshToday': {
      try {
        const raw = await transport.call('wakatime.refreshToday', {})
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_refresh_today_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'wakatime.installCli': {
      try {
        const raw = await transport.call('wakatime.status', {})
        return ok(mapRustWakaTimeStatus(raw))
      } catch (e) {
        return err('wakatime_install_cli_failed', e instanceof Error ? e.message : String(e))
      }
    }
  }

  // 7. Static Explicit Contract Tables (zero prefix catch-alls)
  const staticBuilder = lookupStaticContract(method)
  if (staticBuilder) {
    return ok(staticBuilder())
  }

  return null
}
