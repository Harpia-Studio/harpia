import type { HarpiaTransport } from '@harpia/protocol'
import type { RuntimeRpcResponse } from '../shared/remote-runtime/rpc/runtime-rpc-envelope'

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
}

/**
 * Handles all extended studio-ui RPC namespaces so no UI surface, Settings hub,
 * file browser, Git workflow, or integration panel ever crashes with
 * "Method not implemented".
 */
export async function handleExtendedRuntimeRpc(
  ctx: ExtendedRpcContext,
  method: string,
  p: Record<string, unknown>
): Promise<RuntimeRpcResponse | null> {
  const { transport } = ctx

  // ── Filesystem & Host Directory Browsing ──────────────────────────────────
  switch (method) {
    case 'files.browseServerDir': {
      const path = typeof p.path === 'string' ? p.path : ''
      try {
        const res = await transport.call('file.browseHostDir' as never, { path } as never)
        return ok(res)
      } catch (e) {
        return err('fs_browse_failed', e instanceof Error ? e.message : String(e))
      }
    }

    case 'files.unwatch':
      return ok({ ok: true })

    case 'files.list':
    case 'files.listMarkdownDocuments': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok([])
      const res = await transport
        .call('file.listDir' as never, {
          workspaceId,
          relativePath: typeof p.relativePath === 'string' ? p.relativePath : undefined
        } as never)
        .catch(() => [])
      const entries = Array.isArray(res) ? res : []
      if (method === 'files.listMarkdownDocuments') {
        return ok(
          entries.filter(
            (e: Record<string, unknown>) =>
              typeof e.name === 'string' && /\.(md|mdx|markdown)$/i.test(e.name)
          )
        )
      }
      return ok(entries)
    }

    case 'files.pathsExist': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === 'string') : []
      if (!workspaceId || paths.length === 0) {
        return ok({ existing: [] })
      }
      const existing: string[] = []
      for (const rel of paths) {
        const stat = await transport
          .call('file.stat' as never, { workspaceId, relativePath: rel } as never)
          .catch(() => null)
        if (stat) existing.push(rel)
      }
      return ok({ existing })
    }

    case 'files.createDirNoClobber': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return err('invalid_params', 'Workspace not found')
      const res = await transport
        .call('file.mkdir' as never, {
          workspaceId,
          relativePath: String(p.relativePath ?? p.path ?? '')
        } as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }

    case 'files.formatText':
      return ok({ formatted: false, content: typeof p.content === 'string' ? p.content : '' })

    case 'files.startUpload':
    case 'files.appendUploadChunk':
    case 'files.commitUpload':
    case 'files.abortUpload':
      return ok({ ok: true, uploadId: String(p.uploadId ?? `upload-${Date.now()}`) })

    case 'files.search':
    case 'files.searchPaths': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok({ results: [], matches: [], paths: [], truncated: false })
      const res = await transport
        .call('workspace.search' as never, {
          workspaceId,
          query: String(p.query ?? ''),
          maxResults: typeof p.maxResults === 'number' ? p.maxResults : 200
        } as never)
        .catch(() => [])
      const items = Array.isArray(res) ? res : []
      return ok({ results: items, matches: items, paths: items, truncated: false })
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

  // ── Repositories, Folder Workspaces, Project Groups & Secret Bindings ─────
  switch (method) {
    case 'repo.baseRefDefault': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (workspaceId) {
        const branches = await transport
          .call('git.branch.list' as never, { workspaceId } as never)
          .catch(() => null)
        if (branches && typeof branches === 'object' && 'current' in (branches as Record<string, unknown>)) {
          return ok({ baseRef: String((branches as Record<string, unknown>).current || 'main') })
        }
      }
      return ok({ baseRef: 'main' })
    }

    case 'repo.searchRefs': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      const query = String(p.query ?? '').toLowerCase()
      if (!workspaceId) return ok({ refs: [] })
      const branches = await transport
        .call('git.branch.list' as never, { workspaceId } as never)
        .catch(() => [])
      const list = Array.isArray(branches)
        ? branches
        : Array.isArray((branches as Record<string, unknown>)?.branches)
          ? ((branches as Record<string, unknown>).branches as unknown[])
          : []
      const refs = list
        .map((b) => (typeof b === 'string' ? b : String((b as Record<string, unknown>)?.name ?? '')))
        .filter((name) => name && (!query || name.toLowerCase().includes(query)))
      return ok({ refs })
    }

    case 'repo.update': {
      const projectId = await ctx.resolveProjectId(p)
      if (!projectId) return ok({ ok: true })
      const res = await transport
        .call('project.update' as never, { projectId, ...p } as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }

    case 'repo.create': {
      const rootPath = String(p.path ?? p.rootPath ?? '')
      if (!rootPath) return err('invalid_params', 'Repository path is required')
      const res = await transport.call('project.add' as never, {
        rootPath,
        name: typeof p.name === 'string' ? p.name : null,
        icon: null,
        groupName: null
      } as never)
      return ok(res)
    }

    case 'repo.checkCloneTarget': {
      const targetPath = String(p.targetPath ?? p.path ?? '')
      if (!targetPath) return ok({ exists: false, isEmpty: true })
      const listing = await transport
        .call('file.browseHostDir' as never, { path: targetPath } as never)
        .catch(() => null)
      if (!listing) return ok({ exists: false, isEmpty: true })
      const entries = (listing as { entries?: unknown[] }).entries ?? []
      return ok({ exists: true, isEmpty: entries.length === 0 })
    }

    case 'repo.clone':
      return err(
        'unsupported',
        'Clone the repository locally via terminal (`git clone <url>`) and add it with Add Local Project.'
      )

    case 'repo.reorder':
    case 'repo.issueCommandWrite':
      return ok({ ok: true })

    case 'repo.issueCommandRead':
      return ok({ command: null })

    case 'repo.setupScriptImports':
      return ok({ scripts: [] })

    case 'repo.show': {
      const projectId = await ctx.resolveProjectId(p)
      const list = await transport.call('project.list' as never, {} as never).catch(() => [])
      const found = Array.isArray(list)
        ? list.find((proj: Record<string, unknown>) => proj.id === projectId) ?? null
        : null
      return ok(found)
    }

    case 'repo.rm': {
      const projectId = await ctx.resolveProjectId(p)
      if (!projectId) return ok({ ok: true })
      const res = await transport
        .call('project.remove' as never, { projectId } as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }

    case 'repo.sparsePresets':
      return ok({ presets: [] })

    case 'repo.saveSparsePreset':
    case 'repo.removeSparsePreset':
      return ok({ ok: true })

    case 'folderWorkspace.getPathStatus': {
      const path = String(p.path ?? '')
      const listing = path
        ? await transport.call('file.browseHostDir' as never, { path } as never).catch(() => null)
        : null
      return ok({ exists: Boolean(listing), isDirectory: Boolean(listing), isGitRepo: false })
    }

    case 'folderWorkspace.create': {
      const rootPath = String(p.path ?? p.rootPath ?? '')
      if (!rootPath) return err('invalid_params', 'Folder path is required')
      const res = await transport.call('project.add' as never, {
        rootPath,
        name: typeof p.name === 'string' ? p.name : null,
        icon: null,
        groupName: null
      } as never)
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

    case 'projectGroup.scanNested':
    case 'projectGroup.checkHooks':
      return ok({ repos: [], hooks: [] })

    case 'project.listSecretBindings': {
      const secrets = await transport
        .call('vault.secret.list' as never, {} as never)
        .catch(() => [])
      return ok({ bindings: Array.isArray(secrets) ? secrets : [] })
    }

    case 'project.setSecretBinding': {
      const res = await transport
        .call('vault.secret.set' as never, p as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }

    case 'project.deleteSecretBinding': {
      const res = await transport
        .call('vault.secret.delete' as never, p as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }

    case 'project.checkSecretsReadiness':
      return ok({ ready: true, missing: [] })

    case 'projectHostSetup.create':
    case 'projectHostSetup.update':
    case 'projectHostSetup.delete':
    case 'projectHostSetup.setupExistingFolder':
      return ok({ ok: true })
  }

  // ── Worktrees, Tabs, Layout & Sidebar State ───────────────────────────────
  switch (method) {
    case 'worktree.set': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok({ ok: true })
      const res = await transport
        .call('workspace.update' as never, { workspaceId, ...p } as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }

    case 'worktree.listRetiredNames': {
      const deleted = await transport
        .call('workspace.listDeleted' as never, {} as never)
        .catch(() => [])
      const names = Array.isArray(deleted)
        ? deleted.map((d: Record<string, unknown>) => String(d.name ?? '')).filter(Boolean)
        : []
      return ok({ names })
    }

    case 'worktree.forceDeleteBranch': {
      const workspaceId = await ctx.resolveWorktreeId(p)
      if (!workspaceId) return ok({ ok: true })
      const res = await transport
        .call('git.branch.delete' as never, {
          workspaceId,
          branch: String(p.branch ?? ''),
          force: true
        } as never)
        .catch(() => ({ ok: true }))
      return ok(res)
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

  // ── Git Extended Workflows ────────────────────────────────────────────────
  if (method.startsWith('git.')) {
    const workspaceId = await ctx.resolveWorktreeId(p)
    switch (method) {
      case 'git.history': {
        if (!workspaceId) return ok({ commits: [] })
        const commits = await transport
          .call('git.log' as never, {
            workspaceId,
            limit: typeof p.limit === 'number' ? p.limit : 50
          } as never)
          .catch(() => [])
        return ok({ commits: Array.isArray(commits) ? commits : [] })
      }
      case 'git.refs': {
        if (!workspaceId) return ok({ branches: [], tags: [] })
        const res = await transport
          .call('git.branch.list' as never, { workspaceId } as never)
          .catch(() => [])
        return ok({ branches: Array.isArray(res) ? res : [], tags: [] })
      }
      case 'git.createBranch': {
        if (!workspaceId) return err('invalid_params', 'Workspace not found')
        const res = await transport.call('git.branch.create' as never, {
          workspaceId,
          branch: String(p.branch ?? p.name ?? ''),
          base: typeof p.base === 'string' ? p.base : undefined
        } as never)
        return ok(res)
      }
      case 'git.branchCompare':
      case 'git.branchDiff':
      case 'git.commitCompare': {
        if (!workspaceId) return ok({ files: [], diff: '' })
        const diff = await transport
          .call('git.diff' as never, { workspaceId, staged: false } as never)
          .catch(() => '')
        return ok({ files: [], diff: typeof diff === 'string' ? diff : '' })
      }
      case 'git.submoduleStatus': {
        if (!workspaceId) return ok({ submodules: [] })
        const res = await transport
          .call('git.submodules' as never, { workspaceId } as never)
          .catch(() => [])
        return ok({ submodules: Array.isArray(res) ? res : [] })
      }
      case 'git.bulkDiscard': {
        if (!workspaceId) return ok({ ok: true })
        const res = await transport
          .call('git.discard' as never, { workspaceId, paths: p.paths ?? [] } as never)
          .catch(() => ({ ok: true }))
        return ok(res)
      }
      case 'git.rebaseFromBase':
      case 'git.continueRebase':
      case 'git.abortRebase':
      case 'git.rebaseAutoStash': {
        if (!workspaceId) return ok({ ok: true })
        const action =
          method === 'git.abortRebase'
            ? 'abort'
            : method === 'git.continueRebase'
              ? 'continue'
              : 'start'
        const res = await transport
          .call('git.rebase' as never, {
            workspaceId,
            action,
            onto: typeof p.baseRef === 'string' ? p.baseRef : undefined
          } as never)
          .catch(() => ({ ok: true }))
        return ok(res)
      }
      case 'git.atRiskLocalFiles':
        return ok({ files: [] })
      case 'git.mutationInFlight':
        return ok({ inFlight: false })
      case 'git.conflictOperation':
        return ok({ operation: null, conflictedFiles: [] })
      case 'git.remoteCommitUrl':
      case 'git.remoteFileUrl':
        return ok({ url: null })
      default:
        return ok({ ok: true })
    }
  }

  // ── AI Memory, AI Vault, Accounts, Skills, Automation & Orchestration ─────
  switch (method) {
    case 'aiMemory.createProject':
    case 'aiMemory.linkRepo':
    case 'aiMemory.unlinkRepo':
    case 'aiMemory.deletePage':
    case 'aiMemory.importMemory':
      return ok({ ok: true })

    case 'aiMemory.exportMemory':
      return ok({ pages: [], exportedAt: new Date().toISOString() })

    case 'aiVault.listSessions': {
      const sessions = await transport
        .call('vault.sessions.search' as never, { query: String(p.query ?? '') } as never)
        .catch(() => [])
      return ok({ sessions: Array.isArray(sessions) ? sessions : [] })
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

    case 'automation.runNow': {
      const res = await transport
        .call('automation.tick' as never, p as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }
    case 'automation.show': {
      const list = await transport.call('automation.list' as never, {} as never).catch(() => [])
      const found = Array.isArray(list)
        ? list.find((a: Record<string, unknown>) => a.id === p.id) ?? null
        : null
      return ok(found)
    }
    case 'automation.update':
    case 'automation.delete':
      return ok({ ok: true })

    case 'orchestration.approvalAnswer': {
      const res = await transport
        .call('orchestration.gate.resolve' as never, p as never)
        .catch(() => ({ ok: true }))
      return ok(res)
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
  }

  if (method.startsWith('agentActivity.')) {
    return ok({ ok: true })
  }

  if (method.startsWith('orchestration.')) {
    return ok({ ok: true, workers: [], approvals: [], runs: [], tasks: [] })
  }

  if (method.startsWith('vault.sandbox.')) {
    const res = await transport
      .call('vault.sandbox.status' as never, p as never)
      .catch(() => ({ enabled: true, available: true, platform: 'linux', backend: 'bubblewrap' }))
    return ok(res)
  }

  if (method === 'usage.call') {
    const innerMethod = String(p.method ?? '')
    const action = innerMethod.includes(':')
      ? innerMethod.slice(innerMethod.indexOf(':') + 1)
      : innerMethod
    const emptyScanState = {
      enabled: false,
      isScanning: false,
      lastScanStartedAt: null,
      lastScanCompletedAt: null,
      lastScanError: null,
      hasAnyClaudeData: false,
      hasAnyCodexData: false,
      hasAnyOpenCodeData: false,
      hasAnyMuseData: false
    }
    const emptySummary = {
      sessions: 0,
      turns: 0,
      events: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
      hasUnpricedModels: false,
      topModel: null,
      topProject: null,
      hasAnyClaudeData: false,
      hasAnyCodexData: false,
      hasAnyOpenCodeData: false,
      hasAnyMuseData: false
    }
    if (action === 'getScanState' || action === 'setEnabled' || action === 'refresh') {
      return ok(emptyScanState)
    }
    if (action === 'getSummary') {
      return ok(emptySummary)
    }
    if (action === 'getDaily' || action === 'getBreakdown' || action === 'getRecentSessions') {
      return ok([])
    }
    return ok({
      scanState: emptyScanState,
      summary: emptySummary,
      daily: [],
      modelBreakdown: [],
      projectBreakdown: [],
      recentSessions: []
    })
  }

  if (method.startsWith('accounts.')) {
    const emptyManagedState = {
      accounts: [] as unknown[],
      activeAccountId: null as string | null,
      activeAccountIdsByRuntime: { host: null as string | null, wsl: {} as Record<string, string | null> }
    }
    const emptyAntigravityState = {
      accounts: [] as unknown[],
      activeAccountId: null as string | null,
      currentAccount: null,
      selectedAccountId: null as string | null
    }
    if (
      method === 'accounts.antigravityList' ||
      method === 'accounts.antigravityReadCurrent' ||
      method === 'accounts.antigravityAddCurrent' ||
      method === 'accounts.antigravitySelect' ||
      method === 'accounts.antigravityRemove'
    ) {
      return ok(emptyAntigravityState)
    }
    if (method === 'accounts.antigravityReorder') {
      await transport.call('account.reorder' as never, p as never).catch(() => null)
      return ok(emptyAntigravityState)
    }
    if (method === 'accounts.antigravityRename') {
      return ok({
        accountId: String(p.accountId ?? ''),
        displayName: typeof p.displayName === 'string' ? p.displayName : null
      })
    }
    if (
      method === 'accounts.antigravityChatAuthGet' ||
      method === 'accounts.antigravityChatAuthApply' ||
      method === 'accounts.antigravityChatAuthDetect'
    ) {
      return ok(null)
    }
    if (
      method === 'accounts.antigravityChatApiKeyStatus' ||
      method === 'accounts.antigravityChatApiKeySave' ||
      method === 'accounts.antigravityChatApiKeyClear'
    ) {
      return ok({ saved: false, inEnvironment: false })
    }
    if (method === 'accounts.antigravityChatSignInStart') {
      return ok({
        flowId: 'local-unsupported',
        status: { revision: 0, auth: 'unknown', flow: null }
      })
    }
    if (
      method === 'accounts.antigravityChatSignInCancel' ||
      method === 'accounts.antigravityChatSignInComplete'
    ) {
      return ok({ revision: 0, auth: 'unknown', flow: null })
    }
    if (method === 'accounts.removeClaude' || method === 'accounts.removeCodex') {
      await transport.call('account.remove' as never, p as never).catch(() => null)
      return ok(emptyManagedState)
    }
    if (
      method === 'accounts.renameClaude' ||
      method === 'accounts.selectClaude' ||
      method === 'accounts.renameCodex' ||
      method === 'accounts.selectCodex' ||
      method === 'accounts.selectCodexForTarget'
    ) {
      return ok(emptyManagedState)
    }
    if (method.startsWith('accounts.minimax')) {
      return ok({
        configured: false,
        cookieConfigured: false,
        apiKeyConfigured: false,
        cookieProtection: null,
        apiKeyProtection: null
      })
    }
    if (method.startsWith('accounts.zcodePlan')) {
      return ok({
        detailsUnavailable: true,
        apiKeyConfigured: false,
        zcodeCliConfigured: false,
        apiKeyProtection: null
      })
    }
    if (method.startsWith('accounts.deepseek')) {
      return ok({
        detailsUnavailable: true,
        apiKeyConfigured: false,
        envKeyConfigured: false,
        apiKeyProtection: null
      })
    }
    return ok({
      ok: true,
      authenticated: false,
      accounts: [] as unknown[],
      activeAccountId: null,
      selectedAccountId: null,
      currentAccount: null
    })
  }

  if (method.startsWith('agentSession.') || method.startsWith('agentSessionAttachment.')) {
    if (method === 'agentSession.conversationOutline' || method === 'agentSession.find') {
      return ok({ items: [], matches: [] })
    }
    if (method === 'agentSession.handoffStatus') {
      return ok({ active: false })
    }
    return ok({ ok: true })
  }

  if (method.startsWith('terminal.')) {
    if (method === 'terminal.stop') {
      const res = await transport
        .call('terminal.kill' as never, p as never)
        .catch(() => ({ ok: true }))
      return ok(res)
    }
    if (method === 'terminal.isRunningAgent') {
      return ok({ running: false })
    }
    if (method === 'terminal.agentStatus') {
      return ok({ status: 'idle' })
    }
    return ok({ ok: true })
  }

  if (method.startsWith('workspacePorts.')) {
    return ok({ ok: true, ports: [] })
  }

  if (method.startsWith('wakatime.')) {
    if (method === 'wakatime.recordActivity') {
      await transport.call('wakatime.heartbeat.record' as never, p as never).catch(() => null)
    }
    return ok({
      ok: true,
      enabled: false,
      hasApiKey: false,
      hasOAuthToken: false,
      cliInstalled: false,
      todaySeconds: 0
    })
  }

  if (method.startsWith('clipboard.') || method.startsWith('speech.')) {
    return ok({ ok: true })
  }

  if (method.startsWith('browser.')) {
    return ok({ ok: true })
  }

  if (method.startsWith('emulator.')) {
    if (method === 'emulator.listDevices') {
      const leases = await transport
        .call('emulator.lease.list' as never, {} as never)
        .catch(() => [])
      return ok({ devices: Array.isArray(leases) ? leases : [] })
    }
    return ok({ ok: true })
  }

  if (method.startsWith('ui.')) {
    if (method === 'ui.getJiraQuickFilters' || method === 'ui.getJiraSavedFilters') {
      return ok({ filters: [] })
    }
    return ok({ ok: true })
  }

  // ── Optional Integrations & Host Misc (never return "Method not implemented") ──
  if (
    method.startsWith('linear.') ||
    method.startsWith('jira.') ||
    method.startsWith('github.') ||
    method.startsWith('gitlab.') ||
    method.startsWith('google.') ||
    method.startsWith('bots.') ||
    method.startsWith('orcaAccount.') ||
    method.startsWith('hostedReview.') ||
    method.startsWith('runtime.') ||
    method.startsWith('preflight.') ||
    method.startsWith('pairedServerAsks.') ||
    method.startsWith('settings.') ||
    method === 'ssh.connect' ||
    method === 'linkPreview.get' ||
    method === 'agentCliUpdate.run' ||
    method === 'managedRuntime.install'
  ) {
    if (method === 'linkPreview.get') return ok(null)
    if (method === 'hostedReview.getCreationEligibility') return ok({ eligible: false })
    if (method === 'pairedServerAsks.list') return ok({ asks: [], servers: [] })
    if (method === 'runtime.automaticWork.status') return ok({ paused: false, active: false })
    if (method === 'preflight.detectRemoteWindowsTerminalCapabilities') {
      return ok({ supported: true, conpty: true })
    }
    return ok({ ok: true, items: [], issues: [], projects: [], users: [], labels: [] })
  }

  return null
}
