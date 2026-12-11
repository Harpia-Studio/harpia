import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  BinaryOpcode,
  type AgentAccountRecord,
  type AgentDefinition,
  type AutomationSpec,
  type BinaryFrame,
  type BotProfile,
  type DetectedAgentInfo,
  type EmulatorLeaseRecord,
  type FileTreeEntry,
  type GitBlameInfo,
  type GitChangedFile,
  type GitCommitLogEntry,
  type GitDiffResult,
  type GitStatusSummary,
  type HarpiaTransport,
  type McpServerRecord,
  type MemoryLintReport,
  type MemoryPageRecord,
  type MemorySearchHit,
  type PingResult,
  type PluginRecord,
  type ProjectRecord,
  type ReadWorkspaceFileResult,
  type ScopedSecretMeta,
  type SearchResult,
  type SettingsMapResult,
  type SkillManifest,
  type SystemInfo,
  type TerminalSessionInfo,
  type WorkspaceRecord,
  type WriteWorkspaceFileResult
} from '@harpia/protocol'
import { HarpiaRuntimeClient } from './harpia-runtime-client'
import {
  AccountsListContractSchema,
  AntigravityAccountStateContractSchema,
  AntigravityChatApiKeyStatusSchema,
  AntigravityChatAuthDetectionSchema,
  AntigravityChatSignInStatusSchema,
  GitStatusContractSchema,
  ProviderAccountStateSchema,
  SettingsContractSchema,
  WakaTimeStatusSchema
} from './harpia-rpc-contracts'

// Real @harpia/protocol fixtures matching Rust harpia-core serialization shapes.
const MOCK_SYSTEM_INFO: SystemInfo = {
  appName: 'harpia',
  appVersion: '0.1.0',
  channel: 'dev',
  identifier: 'dev.getharpia.studio',
  protocolVersion: 1,
  instanceDir: '/tmp/harpia-dev',
  os: 'linux',
  arch: 'x86_64',
  pid: 4242,
  subsystems: [{ name: 'workspaces', ready: true, detail: 'ok' }]
}

const MOCK_PING_RESULT: PingResult = {
  pong: true,
  echo: 'contract-mock',
  channel: 'dev',
  protocolVersion: 1,
  serverTimestampMs: 1700000000000
}

const MOCK_ACCOUNTS: AgentAccountRecord[] = [
  {
    id: 'agy-1',
    provider: 'antigravity',
    label: 'dev@example.com',
    homeDir: '/tmp/accounts/agy-1',
    priority: 1,
    paused: false,
    isSystemDefault: true,
    cooldownUntilMs: null,
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000
  },
  {
    id: 'claude-1',
    provider: 'claude',
    label: 'claude@example.com',
    homeDir: '/tmp/accounts/claude-1',
    priority: 1,
    paused: false,
    isSystemDefault: true,
    cooldownUntilMs: null,
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000
  }
]

const MOCK_PROJECTS: ProjectRecord[] = [
  {
    id: 'proj-1',
    name: 'demo',
    rootPath: '/tmp/demo',
    kind: 'git',
    hidden: false,
    icon: null,
    groupName: null,
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000
  }
]

const MOCK_WORKSPACES: WorkspaceRecord[] = [
  {
    id: 'ws-1',
    projectId: 'proj-1',
    parentWorkspaceId: null,
    name: 'main',
    displayName: 'main',
    displayNamePinned: false,
    path: '/tmp/demo',
    branch: 'main',
    baseRef: 'main',
    kind: 'worktree',
    emoji: null,
    isPinned: false,
    isSleeping: false,
    sortOrder: 0,
    isArchived: false,
    deletedAtMs: null,
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000
  }
]

const MOCK_GIT_STATUS: GitStatusSummary = {
  branch: 'main',
  detached: false,
  ahead: 1,
  behind: 0,
  staged: 1,
  unstaged: 0,
  untracked: 1,
  dirty: true
}

const MOCK_GIT_CHANGED_FILES: GitChangedFile[] = [
  {
    relativePath: 'README.md',
    status: 'M ',
    staged: true,
    unstaged: false,
    untracked: false,
    conflicted: false
  },
  {
    relativePath: 'sub/untracked.txt',
    status: '??',
    staged: false,
    unstaged: false,
    untracked: true,
    conflicted: false
  }
]

const MOCK_GIT_LOG: GitCommitLogEntry[] = [
  {
    hash: '0123456789abcdef0123456789abcdef01234567',
    shortHash: '0123456',
    parents: [],
    author: 'Harpia Test',
    dateIso: '2026-01-01T00:00:00Z',
    subject: 'initial commit',
    refs: ['HEAD -> main']
  }
]

const MOCK_GIT_BLAME: GitBlameInfo = {
  commitHash: '0123456789abcdef0123456789abcdef01234567',
  author: 'Harpia Test',
  summary: 'initial commit',
  line: 1
}

const MOCK_GIT_DIFF: GitDiffResult = {
  diff: 'diff --git a/README.md b/README.md\n',
  truncated: false,
  totalBytes: 34
}

const MOCK_SETTINGS: SettingsMapResult = {
  entries: { theme: 'dark' }
}

const MOCK_SKILLS: SkillManifest[] = [
  {
    name: 'demo-skill',
    description: 'Demo skill from protocol fixture',
    rootKind: 'user',
    path: '/tmp/skills/demo-skill',
    treeSha256: 'deadbeef',
    fileCount: 1
  }
]

const MOCK_AUTOMATIONS: AutomationSpec[] = [
  {
    id: 'auto-1',
    name: 'Nightly Check',
    enabled: true,
    scheduleKind: 'cron',
    cronExpr: '0 2 * * *',
    intervalSecs: null,
    onceDeadlineMs: null,
    eventKind: null,
    filterTextContains: null,
    filterFromOwnerOnly: false,
    targetWorkspaceId: 'ws-1',
    targetBotId: null,
    prompt: 'Run nightly diagnostics',
    lastRunAtMs: null,
    createdAtMs: 1700000000000
  }
]

const MOCK_TERMINALS: TerminalSessionInfo[] = [
  {
    id: 'term-1',
    ptyId: 7,
    workspaceId: 'ws-1',
    title: 'bash',
    cwd: '/tmp/demo',
    shell: '/bin/bash',
    cols: 120,
    rows: 32,
    pid: 12345,
    fgPgid: 12345,
    fgProcess: 'bash',
    alive: true,
    exitCode: null,
    promptReady: true,
    advertisedUrls: [],
    createdAtMs: 1700000000000
  }
]

const MOCK_AGENT_DEFINITION: AgentDefinition = {
  id: 'claude',
  name: 'Claude Code',
  surface: 'tui',
  detectCmd: 'claude',
  detectCmdAliases: [],
  launchCmd: ['claude'],
  promptInjectionMode: 'argv',
  draftPromptFlag: null,
  draftPromptEnvVar: null,
  accountHomeEnvVar: 'CLAUDE_CONFIG_DIR',
  preflightTrust: false,
  suppressOscColorQueryReplies: false,
  capabilities: {
    fork: 'checkpoint',
    copyConversation: true,
    compact: true,
    rewind: true,
    steering: true,
    supportsMultiAccount: true
  }
}

const MOCK_AGENT_CATALOG: AgentDefinition[] = [MOCK_AGENT_DEFINITION]

const MOCK_INSTALLED_AGENTS: DetectedAgentInfo[] = [
  {
    definition: MOCK_AGENT_DEFINITION,
    installed: true,
    resolvedPath: '/usr/bin/claude'
  }
]

const MOCK_BOTS: BotProfile[] = [
  {
    id: 'bot-1',
    name: 'Reviewer',
    folder: 'reviewer',
    homePath: '/tmp/bots/reviewer',
    persona: 'Code reviewer',
    defaultAgentId: 'claude',
    createdAtMs: 1700000000000
  }
]

const MOCK_FILE_ENTRIES: FileTreeEntry[] = [
  {
    name: 'README.md',
    relativePath: 'README.md',
    isDir: false,
    sizeBytes: 24
  }
]

const MOCK_READ_FILE: ReadWorkspaceFileResult = {
  relativePath: 'README.md',
  content: '# Harpia Contract Repo\n',
  sha256: 'abc123',
  isBinary: false,
  truncated: false,
  sizeBytes: 23,
  language: 'markdown'
}

const MOCK_WRITE_FILE: WriteWorkspaceFileResult = {
  relativePath: 'README.md',
  sha256: 'def456',
  bytesWritten: 23
}

const MOCK_SEARCH_RESULT: SearchResult = {
  matches: [
    {
      relativePath: 'src/nested/hello.ts',
      lineNumber: 4,
      lineText: 'export const NEEDLE = "harpia-contract"'
    }
  ],
  truncated: false,
  timedOut: false,
  elapsedMs: 3
}

const MOCK_MEMORY_PAGES: MemoryPageRecord[] = [
  {
    slug: 'architecture/overview',
    title: 'Architecture Overview',
    projectId: 'proj-1',
    tags: ['architecture'],
    contentMd: '# Architecture\nDetails here.\n',
    sha256: 'memsha1',
    updatedAtMs: 1700000000000
  }
]

const MOCK_MEMORY_SEARCH_HITS: MemorySearchHit[] = [
  {
    slug: 'architecture/overview',
    title: 'Architecture Overview',
    snippet: 'Details here.',
    score: 0.95
  }
]

const MOCK_MEMORY_LINT: MemoryLintReport = {
  totalPages: 1,
  emptyPages: [],
  duplicateTitles: []
}

const MOCK_MCP_SERVERS: McpServerRecord[] = []
const MOCK_PLUGINS: PluginRecord[] = []
const MOCK_EMULATOR_LEASES: EmulatorLeaseRecord[] = []
const MOCK_SCOPED_SECRETS: ScopedSecretMeta[] = []

function createTypedMockTransport(): HarpiaTransport {
  const counts = new Map<string, number>()
  return {
    kind: 'websocket',
    endpointLabel: 'contract-mock',
    call: async <TResult,>(method: string, params?: unknown): Promise<TResult> => {
      counts.set(method, (counts.get(method) ?? 0) + 1)
      if (method === 'system.info') return MOCK_SYSTEM_INFO as unknown as TResult
      if (method === 'system.ping') return MOCK_PING_RESULT as unknown as TResult
      if (method === 'account.list') return MOCK_ACCOUNTS as unknown as TResult
      if (method === 'project.list') return MOCK_PROJECTS as unknown as TResult
      if (method === 'workspace.list') return MOCK_WORKSPACES as unknown as TResult
      if (method === 'workspace.gitStatus') return MOCK_GIT_STATUS as unknown as TResult
      if (method === 'git.changedFiles') return MOCK_GIT_CHANGED_FILES as unknown as TResult
      if (method === 'git.branch.list') {
        const branches: Array<{
          name: string
          isCurrent: boolean
          upstream: string | null
          headSha: string
        }> = [
          {
            name: 'main',
            isCurrent: true,
            upstream: 'origin/main',
            headSha: '0123456'
          }
        ]
        return branches as unknown as TResult
      }
      if (method === 'git.log') return MOCK_GIT_LOG as unknown as TResult
      if (method === 'git.blame') return MOCK_GIT_BLAME as unknown as TResult
      if (method === 'git.blameFile') {
        return { lines: [] } as unknown as TResult
      }
      if (method === 'git.readBlob') {
        return { content: '', isBinary: false, exists: false } as unknown as TResult
      }
      if (method === 'git.diff') return MOCK_GIT_DIFF as unknown as TResult
      if (method === 'git.submodules') {
        const subs: Array<{ commit: string; path: string; status: string }> = []
        return subs as unknown as TResult
      }
      if (method === 'git.upstreamStatus') {
        const status: { ahead: number; behind: number; upstream: string | null } = {
          ahead: 1,
          behind: 0,
          upstream: 'origin/main'
        }
        return status as unknown as TResult
      }
      if (method === 'settings.get') return MOCK_SETTINGS as unknown as TResult
      if (method === 'skills.list') return MOCK_SKILLS as unknown as TResult
      if (method === 'automation.list') return MOCK_AUTOMATIONS as unknown as TResult
      if (method === 'terminal.list') return MOCK_TERMINALS as unknown as TResult
      if (method === 'agent.catalog') return MOCK_AGENT_CATALOG as unknown as TResult
      if (method === 'agent.installed') return MOCK_INSTALLED_AGENTS as unknown as TResult
      if (method === 'bot.list') return MOCK_BOTS as unknown as TResult
      if (method === 'file.browseHostDir') {
        const p = (params as { path?: string } | undefined)?.path ?? '/tmp'
        const res: {
          resolvedPath: string
          entries: Array<{ name: string; isDirectory: boolean; isSymlink: boolean }>
          pathFlavor: 'posix' | 'win32'
        } = { resolvedPath: p, entries: [], pathFlavor: 'posix' }
        return res as unknown as TResult
      }
      if (method === 'file.listDir') return MOCK_FILE_ENTRIES as unknown as TResult
      if (method === 'file.read') return MOCK_READ_FILE as unknown as TResult
      if (method === 'file.write') return MOCK_WRITE_FILE as unknown as TResult
      if (method === 'workspace.search') return MOCK_SEARCH_RESULT as unknown as TResult
      if (method === 'memory.list') return MOCK_MEMORY_PAGES as unknown as TResult
      if (method === 'memory.read') return MOCK_MEMORY_PAGES[0] as unknown as TResult
      if (method === 'memory.search') return MOCK_MEMORY_SEARCH_HITS as unknown as TResult
      if (method === 'memory.lint') return MOCK_MEMORY_LINT as unknown as TResult
      if (method === 'mcp.server.list') return MOCK_MCP_SERVERS as unknown as TResult
      if (method === 'plugin.list') return MOCK_PLUGINS as unknown as TResult
      if (method === 'emulator.lease.list') return MOCK_EMULATOR_LEASES as unknown as TResult
      if (method === 'vault.sessions.search') {
        const res: {
          hits: Array<Record<string, unknown>>
          scannedFiles: number
          nextCursor: number | null
        } = { hits: [], scannedFiles: 0, nextCursor: null }
        return res as unknown as TResult
      }
      if (method === 'vault.secret.list') return MOCK_SCOPED_SECRETS as unknown as TResult
      if (method === 'vault.sandbox.status') {
        return {
          enabled: true,
          available: true,
          platform: 'linux',
          backend: 'bubblewrap'
        } as unknown as TResult
      }
      return { ok: true } as unknown as TResult
    },
    echoBinaryFrame: async () => ({ channelId: 0, opcode: BinaryOpcode.Data, payload: new Uint8Array() }),
    subscribe: () => () => {},
    systemInfo: async () => MOCK_SYSTEM_INFO,
    ping: async () => MOCK_PING_RESULT
  }
}

describe('HarpiaRuntimeClient Zod schema contracts', () => {
  it('validates real payload shapes for every accounts.* RPC (never generic { ok: true })', async () => {
    const client = new HarpiaRuntimeClient({
      transport: createTypedMockTransport(),
      environmentId: 'harpia-local'
    })

    const listRes = await client.call('accounts.list', {})
    expect(listRes.ok).toBe(true)
    if (listRes.ok) {
      const parsed = AccountsListContractSchema.parse(listRes.result)
      expect(parsed.claude.accounts.length).toBe(1)
      expect(parsed.codex.accounts).toEqual([])
      expect(parsed.rateLimits).not.toBeNull()
      expect('antigravity' in (parsed.rateLimits ?? {})).toBe(true)
    }

    for (const method of [
      'accounts.antigravityList',
      'accounts.antigravityReadCurrent',
      'accounts.antigravityAddCurrent',
      'accounts.antigravitySelect',
      'accounts.antigravityRemove',
      'accounts.antigravityReorder'
    ]) {
      const res = await client.call(method, { target: { runtime: 'host' }, accountId: 'agy-1' })
      expect(res.ok, `${method} must succeed`).toBe(true)
      if (res.ok) {
        const parsed = AntigravityAccountStateContractSchema.parse(res.result)
        expect(Array.isArray(parsed.accounts)).toBe(true)
      }
    }

    const detectRes = await client.call('accounts.antigravityChatAuthDetect', {})
    expect(detectRes.ok).toBe(true)
    if (detectRes.ok) {
      AntigravityChatAuthDetectionSchema.parse(detectRes.result)
    }

    const apiKeyRes = await client.call('accounts.antigravityChatApiKeyStatus', {})
    expect(apiKeyRes.ok).toBe(true)
    if (apiKeyRes.ok) {
      AntigravityChatApiKeyStatusSchema.parse(apiKeyRes.result)
    }

    const signInStartRes = await client.call('accounts.antigravityChatSignInStart', {})
    expect(signInStartRes.ok).toBe(true)
    if (signInStartRes.ok) {
      z.object({
        flowId: z.string(),
        status: AntigravityChatSignInStatusSchema
      }).parse(signInStartRes.result)
    }

    for (const method of [
      'accounts.selectClaude',
      'accounts.renameClaude',
      'accounts.removeClaude',
      'accounts.selectCodex',
      'accounts.selectCodexForTarget',
      'accounts.renameCodex',
      'accounts.removeCodex',
      'accounts.listData',
      'accounts.addData',
      'accounts.selectData',
      'accounts.removeData'
    ]) {
      const res = await client.call(method, { accountId: 'claude-1' })
      expect(res.ok, `${method} must succeed`).toBe(true)
      if (res.ok) {
        ProviderAccountStateSchema.parse(res.result)
      }
    }

    const resetCreditRes = await client.call('accounts.consumeCodexResetCredit', {})
    expect(resetCreditRes.ok).toBe(true)
    if (resetCreditRes.ok) {
      z.object({
        outcome: z.string(),
        state: z.object({ antigravity: z.unknown(), claude: z.unknown(), codex: z.unknown() }).passthrough()
      }).parse(resetCreditRes.result)
    }
  })

  it('validates payload schemas across git, worktree, settings, skills, plugins, mcpServers, orchestration, agentSession, terminal, wakatime, and integrations', async () => {
    const client = new HarpiaRuntimeClient({
      transport: createTypedMockTransport(),
      environmentId: 'harpia-local'
    })

    const assertions: Array<[string, Record<string, unknown>, z.ZodTypeAny]> = [
      ['git.status', { workspaceId: 'ws-1' }, GitStatusContractSchema],
      [
        'git.history',
        { workspaceId: 'ws-1' },
        z.object({
          items: z.array(z.unknown()),
          hasIncomingChanges: z.boolean(),
          hasOutgoingChanges: z.boolean(),
          hasMore: z.boolean(),
          limit: z.number()
        })
      ],
      ['git.refs', { workspaceId: 'ws-1' }, z.array(z.object({ id: z.string(), name: z.string() }).passthrough())],
      ['git.localBranches', { workspaceId: 'ws-1' }, z.object({ branches: z.array(z.string()), current: z.string().nullable() })],
      [
        'git.blame',
        { workspaceId: 'ws-1', filePath: 'README.md' },
        z.union([
          z.object({ kind: z.literal('ready'), headOid: z.string(), commits: z.array(z.unknown()), ranges: z.array(z.number()), headText: z.string() }),
          z.object({ kind: z.enum(['untracked', 'too-large', 'unavailable', 'unchanged']) })
        ])
      ],
      [
        'git.commitDiff',
        { workspaceId: 'ws-1', commitOid: 'HEAD', filePath: 'README.md' },
        z.object({
          kind: z.enum(['text', 'binary']),
          originalContent: z.string(),
          modifiedContent: z.string(),
          originalIsBinary: z.boolean(),
          modifiedIsBinary: z.boolean()
        })
      ],
      [
        'git.submoduleStatus',
        { workspaceId: 'ws-1' },
        z.object({ entries: z.array(z.unknown()), conflictOperation: z.string() }).passthrough()
      ],
      ['git.atRiskLocalFiles', { workspaceId: 'ws-1' }, z.object({ files: z.array(z.unknown()) })],
      ['git.conflictOperation', { workspaceId: 'ws-1' }, z.enum(['merge', 'rebase', 'cherry-pick', 'revert', 'unknown'])],
      ['git.localBaseBranchSyncStatus', { workspaceId: 'ws-1' }, z.object({ hasUpstream: z.boolean(), ahead: z.number(), behind: z.number() }).passthrough()],
      ['worktree.list', {}, z.object({ worktrees: z.array(z.unknown()) })],
      ['worktree.listRetiredNames', {}, z.object({ names: z.array(z.string()) })],
      ['worktree.previewNestedRemoval', {}, z.object({ nestedWorktrees: z.array(z.unknown()), hasNested: z.boolean() })],
      ['repo.list', {}, z.object({ repos: z.array(z.unknown()) })],
      ['repo.searchRefs', { workspaceId: 'ws-1', query: '' }, z.object({ refs: z.array(z.string()) })],
      ['repo.sparsePresets', {}, z.object({ presets: z.array(z.unknown()) })],
      ['settings.get', {}, SettingsContractSchema],
      ['skills.discover', {}, z.object({ skills: z.array(z.unknown()) }).passthrough()],
      ['plugins.list', {}, z.object({ plugins: z.array(z.unknown()) }).passthrough()],
      ['mcpServers.list', {}, z.object({ servers: z.array(z.unknown()) }).passthrough()],
      ['mcpServers.sessions.stale', {}, z.object({ count: z.number(), sessions: z.array(z.unknown()) }).passthrough()],
      ['orchestration.sessionWorkers', {}, z.object({ workers: z.array(z.unknown()) })],
      ['agentSession.agents', {}, z.object({ agents: z.array(z.unknown()) })],
      ['agentSession.conversationOutline', {}, z.object({ items: z.array(z.unknown()), matches: z.array(z.unknown()) })],
      ['agentSession.handoffStatus', {}, z.object({ active: z.boolean() })],
      ['terminal.list', {}, z.object({ terminals: z.array(z.unknown()) })],
      ['terminal.isRunningAgent', {}, z.object({ running: z.boolean() })],
      ['terminal.agentStatus', {}, z.object({ status: z.string() })],
      ['wakatime.getStatus', {}, WakaTimeStatusSchema],
      ['wakatime.refreshToday', {}, WakaTimeStatusSchema],
      ['emulator.listDevices', {}, z.object({ devices: z.array(z.unknown()) })],
      ['emulator.availability', {}, z.object({ available: z.boolean(), ios: z.object({ devices: z.array(z.unknown()) }).passthrough(), android: z.object({ devices: z.array(z.unknown()) }).passthrough() }).passthrough()],
      ['github.listAssignableUsers', {}, z.array(z.unknown())],
      ['github.listLabels', {}, z.array(z.unknown())],
      ['github.listBindableAccounts', {}, z.object({ accounts: z.array(z.unknown()) }).passthrough()],
      ['jira.listIssues', {}, z.object({ issues: z.array(z.unknown()), total: z.number() }).passthrough()],
      ['jira.listProjects', {}, z.array(z.unknown())],
      ['linear.listIssues', {}, z.object({ issues: z.array(z.unknown()) }).passthrough()],
      ['linear.listTeams', {}, z.array(z.unknown())],
      ['google.status', {}, z.object({ connected: z.boolean(), accounts: z.array(z.unknown()) }).passthrough()],
      ['bots.roster', {}, z.object({ bots: z.array(z.unknown()), groups: z.array(z.unknown()) })],
      ['bots.agentChoices', {}, z.object({ agents: z.array(z.unknown()), choices: z.array(z.unknown()) })],
      ['aiMemory.listProjects', {}, z.array(z.object({ workspace: z.string(), project: z.string() }).passthrough())],
      ['aiVault.listSessions', {}, z.object({ sessions: z.array(z.unknown()) })],
      ['pairedServerAsks.list', {}, z.object({ asks: z.array(z.unknown()), servers: z.array(z.unknown()) })],
      ['orcaAccount.status', {}, z.object({ signedIn: z.boolean(), account: z.unknown().nullable() })],
      ['ui.getJiraQuickFilters', {}, z.object({ filters: z.array(z.unknown()) })],
      ['files.browseServerDir', { path: '/tmp' }, z.object({ resolvedPath: z.string(), entries: z.array(z.unknown()) }).passthrough()]
    ]

    for (const [method, params, schema] of assertions) {
      const res = await client.call(method, params)
      expect(res.ok, `${method} must succeed`).toBe(true)
      if (res.ok) {
        const parsed = schema.safeParse(res.result)
        expect(
          parsed.success,
          `${method} schema failed: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`
        ).toBe(true)
      }
    }
  })

  it('emits immediate valid initial snapshots on all snapshot-expecting subscriptions', async () => {
    const client = new HarpiaRuntimeClient({
      transport: createTypedMockTransport(),
      environmentId: 'harpia-local'
    })

    const subExpectations: Array<[string, Record<string, unknown>, z.ZodTypeAny]> = [
      [
        'accounts.subscribe',
        {},
        z.object({ type: z.literal('snapshot'), snapshot: AccountsListContractSchema })
      ],
      ['accounts.antigravityChatSignInSubscribe', {}, AntigravityChatSignInStatusSchema],
      ['accounts.antigravityLoginSubscribe', {}, z.object({ loginRevision: z.number() })],
      ['wakatime.subscribeStatus', {}, z.object({ type: z.literal('ready'), snapshot: z.unknown().nullable() })],
      ['session.tabs.subscribe', { worktreeId: 'ws-1' }, z.object({ type: z.literal('snapshot'), tabs: z.array(z.unknown()) }).passthrough()],
      ['session.tabs.subscribeAll', {}, z.object({ type: z.literal('snapshots'), snapshots: z.array(z.unknown()), authoritative: z.boolean() }).passthrough()],
      ['orchestration.workerApprovalsSubscribe', {}, z.object({ type: z.literal('snapshot'), approvals: z.array(z.unknown()) })],
      ['orchestration.workerDockSubscribe', {}, z.object({ type: z.literal('snapshot'), workers: z.array(z.unknown()) })],
      ['managedRuntime.subscribe', { agent: 'claude' }, z.object({ type: z.literal('snapshot'), state: z.string() })],
      ['agentSession.subscribeAvailability', {}, z.object({ type: z.literal('snapshot'), agents: z.array(z.unknown()) }).passthrough()]
    ]

    for (const [method, params, schema] of subExpectations) {
      const received: unknown[] = []
      const sub = await client.subscribe(method, params, {
        onResponse: (resp) => {
          expect(resp.ok, `${method} snapshot must be ok`).toBe(true)
          if (resp.ok) {
            received.push(resp.result)
          }
        }
      })
      sub.unsubscribe()
      expect(received.length, `${method} must emit an initial snapshot immediately`).toBeGreaterThanOrEqual(1)
      const parsed = schema.safeParse(received[0])
      expect(
        parsed.success,
        `${method} snapshot schema failed: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`
      ).toBe(true)
    }
  })

  it('invalidates accounts.list cache after account mutations', async () => {
    let accountListCalls = 0
    const base = createTypedMockTransport()
    const transport: HarpiaTransport = {
      ...base,
      call: async <TResult,>(method: string, params?: unknown) => {
        if (method === 'account.list') accountListCalls += 1
        return base.call<TResult>(method, params)
      }
    }
    const client = new HarpiaRuntimeClient({ transport, environmentId: 'harpia-local' })

    await client.call('accounts.list', {})
    await client.call('accounts.list', {})
    expect(accountListCalls).toBe(1)

    await client.call('accounts.removeClaude', { accountId: 'claude-1' })
    const before = accountListCalls
    await client.call('accounts.list', {})
    expect(accountListCalls).toBe(before + 1)
  })

  it('maps real @harpia/protocol fixture payloads accurately across git, files, memory, automations, bots, and terminals', async () => {
    const client = new HarpiaRuntimeClient({
      transport: createTypedMockTransport(),
      environmentId: 'harpia-local'
    })

    // Warm workspace index from real ProjectRecord[] / WorkspaceRecord[] fixtures.
    const wtListRes = await client.call('worktree.list', {})
    expect(wtListRes.ok).toBe(true)

    const gitStatusRes = await client.call('git.status', { worktree: 'id:proj-1::/tmp/demo' })
    expect(gitStatusRes.ok).toBe(true)
    if (gitStatusRes.ok) {
      const status = gitStatusRes.result as {
        branch: string
        ahead: number
        entries: Array<{ path: string; area: string }>
      }
      expect(status.branch).toBe('main')
      expect(status.ahead).toBe(1)
      expect(status.entries.some((e) => e.path === 'README.md' && e.area === 'staged')).toBe(true)
      expect(status.entries.some((e) => e.path === 'sub/untracked.txt' && e.area === 'untracked')).toBe(true)
    }

    const historyRes = await client.call('git.history', { workspaceId: 'ws-1', limit: 10 })
    expect(historyRes.ok).toBe(true)
    if (historyRes.ok) {
      const history = historyRes.result as { items: Array<{ oid?: string; hash?: string; subject?: string }> }
      expect(history.items.length).toBe(1)
    }

    const readRes = await client.call('files.read', { workspaceId: 'ws-1', relativePath: 'README.md' })
    expect(readRes.ok).toBe(true)
    if (readRes.ok) {
      const file = readRes.result as { content: string; isBinary: boolean; sha256?: string }
      expect(file.content).toBe('# Harpia Contract Repo\n')
      expect(file.isBinary).toBe(false)
      expect(file.sha256).toBe('abc123')
    }

    const searchRes = await client.call('files.search', { workspaceId: 'ws-1', query: 'NEEDLE' })
    expect(searchRes.ok).toBe(true)
    if (searchRes.ok) {
      const search = searchRes.result as {
        totalMatches: number
        files: Array<{ relativePath: string; matches: Array<{ line: number }> }>
      }
      expect(search.totalMatches).toBe(1)
      expect(search.files[0]?.relativePath).toBe('src/nested/hello.ts')
      expect(search.files[0]?.matches[0]?.line).toBe(4)
    }

    const memListRes = await client.call('aiMemory.listPages', {})
    expect(memListRes.ok).toBe(true)
    if (memListRes.ok) {
      expect(Array.isArray(memListRes.result)).toBe(true)
      expect((memListRes.result as unknown[]).length).toBe(1)
    }

    const memReadRes = await client.call('aiMemory.readPage', { slug: 'architecture/overview' })
    expect(memReadRes.ok).toBe(true)
    if (memReadRes.ok) {
      const page = memReadRes.result as { rawMarkdown?: string; title?: string }
      expect(page.rawMarkdown).toContain('# Architecture')
    }

    const memSearchRes = await client.call('aiMemory.search', { query: 'Architecture' })
    expect(memSearchRes.ok).toBe(true)
    if (memSearchRes.ok) {
      expect(Array.isArray(memSearchRes.result)).toBe(true)
      expect((memSearchRes.result as unknown[]).length).toBe(1)
    }

    const memMaintRes = await client.call('aiMemory.runMaintenance', { action: 'lint' })
    expect(memMaintRes.ok).toBe(true)
    if (memMaintRes.ok) {
      expect((memMaintRes.result as { ok: boolean }).ok).toBe(true)
    }

    const autoListRes = await client.call('automation.list', {})
    expect(autoListRes.ok).toBe(true)
    if (autoListRes.ok) {
      const list = autoListRes.result as {
        automations: Array<{ id: string; name: string }>
        items: Array<{ automationId: string }>
      }
      expect(list.automations.some((a) => a.id === 'auto-1' && a.name === 'Nightly Check')).toBe(true)
      expect(list.items.some((i) => i.automationId === 'auto-1')).toBe(true)
    }

    const termListRes = await client.call('terminal.list', {})
    expect(termListRes.ok).toBe(true)
    if (termListRes.ok) {
      const list = termListRes.result as { terminals: Array<{ id?: string }> }
      expect(list.terminals.length).toBe(1)
    }

    const botsRes = await client.call('bots.list', {})
    expect(botsRes.ok).toBe(true)
    if (botsRes.ok) {
      const listed = botsRes.result as { bots: Array<{ id?: string; name?: string }> }
      expect(listed.bots.length).toBe(1)
      expect(listed.bots[0]?.id).toBe('bot-1')
      expect(listed.bots[0]?.name).toBe('Reviewer')
    }
  })
})

function findHarpiaBinary(): string | null {
  const repoRoot = path.resolve(__dirname, '../../../..')
  for (const rel of ['target/debug/harpia', 'target/release/harpia']) {
    const candidate = path.join(repoRoot, rel)
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

describe('Live TS <-> Rust harpia-core contract verification', () => {
  const binary = findHarpiaBinary()

  it.skipIf(!binary)(
    'validates real harpia-core RPC responses over HTTP against Zod contracts',
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harpia-contract-'))
      const dataDir = path.join(tmpRoot, 'data')
      const repoDir = path.join(tmpRoot, 'sample-repo')
      fs.mkdirSync(dataDir, { recursive: true })
      fs.mkdirSync(repoDir, { recursive: true })

      // Initialize a real git repository for genuine git/workspace RPC verification.
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@harpia.local'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Harpia Test'], { cwd: repoDir, stdio: 'ignore' })
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Harpia Contract Repo\n')
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

      const child = spawn(binary!, ['serve', '--host', '127.0.0.1', '--port', '0'], {
        env: {
          ...process.env,
          HARPIA_CHANNEL: 'dev',
          HARPIA_INSTANCE_DIR: dataDir,
          HARPIA_DEV_INSTANCE_DIR: dataDir,
          XDG_DATA_HOME: dataDir
        },
        stdio: ['ignore', 'pipe', 'pipe']
      })

      try {
        const baseUrl = await new Promise<string>((resolve, reject) => {
          let buf = ''
          const timer = setTimeout(() => reject(new Error(`harpia serve timed out. stdout=${buf}`)), 15_000)
          child.stdout.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8')
            const match = buf.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)
            if (match) {
              clearTimeout(timer)
              resolve(match[1])
            }
          })
          child.on('exit', (code) => {
            clearTimeout(timer)
            reject(new Error(`harpia serve exited early with code ${code}. stdout=${buf}`))
          })
        })

        let reqSeq = 0
        const liveTransport: HarpiaTransport = {
          kind: 'websocket',
          endpointLabel: baseUrl,
          call: async <TResult,>(method: string, params: unknown = {}): Promise<TResult> => {
            const resp = await fetch(`${baseUrl}/api/rpc`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: `live-${++reqSeq}`, method, params })
            })
            const json = (await resp.json()) as {
              ok: boolean
              result?: TResult
              error?: { code?: string; message?: string }
            }
            if (!json.ok) {
              throw new Error(json.error?.message ?? `RPC failed: ${method}`)
            }
            return json.result as TResult
          },
          echoBinaryFrame: async () => ({ channelId: 0, opcode: BinaryOpcode.Data, payload: new Uint8Array() }),
          subscribe: () => () => {},
          systemInfo: async () => liveTransport.call<SystemInfo>('system.info', null),
          ping: async (params) =>
            liveTransport.call<PingResult>('system.ping', params ?? { message: 'contract-test' })
        }

        const client = new HarpiaRuntimeClient({
          transport: liveTransport,
          environmentId: 'harpia-local'
        })

        // 1. Add real git project & verify project/worktree contracts.
        const added = await client.call('repo.add', { path: repoDir })
        expect(added.ok).toBe(true)

        const reposRes = await client.call('repo.list', {})
        expect(reposRes.ok).toBe(true)
        if (reposRes.ok) {
          const parsed = z.object({ repos: z.array(z.unknown()).min(1) }).parse(reposRes.result)
          expect(parsed.repos.length).toBeGreaterThanOrEqual(1)
        }

        // 2. Accounts & Antigravity contracts against real Rust account.list.
        const accountsRes = await client.call('accounts.list', {})
        expect(accountsRes.ok).toBe(true)
        if (accountsRes.ok) {
          AccountsListContractSchema.parse(accountsRes.result)
        }

        const agyRes = await client.call('accounts.antigravityList', { target: { runtime: 'host' } })
        expect(agyRes.ok).toBe(true)
        if (agyRes.ok) {
          AntigravityAccountStateContractSchema.parse(agyRes.result)
        }

        // 3. Settings read/write round-trip against real Rust SQLite store.
        const setRes = await client.call('settings.set', { key: 'theme', value: 'dark' })
        expect(setRes.ok).toBe(true)
        const getRes = await client.call('settings.get', {})
        expect(getRes.ok).toBe(true)
        if (getRes.ok) {
          SettingsContractSchema.parse(getRes.result)
        }

        // 4. Host directory browser against real filesystem.
        const browseRes = await client.call('files.browseServerDir', { path: repoDir })
        expect(browseRes.ok).toBe(true)
        if (browseRes.ok) {
          const parsed = z
            .object({ resolvedPath: z.string(), entries: z.array(z.unknown()) })
            .passthrough()
            .parse(browseRes.result)
          expect(parsed.entries.length).toBeGreaterThanOrEqual(1)
        }

        // 5. Additional live Rust contracts (plugins, mcpServers, skills, terminals, stats, git).
        const pluginsRes = await client.call('plugins.list', {})
        expect(pluginsRes.ok).toBe(true)
        if (pluginsRes.ok) {
          z.object({ plugins: z.array(z.unknown()) }).parse(pluginsRes.result)
        }

        const mcpRes = await client.call('mcpServers.list', {})
        expect(mcpRes.ok).toBe(true)
        if (mcpRes.ok) {
          z.object({ servers: z.array(z.unknown()) }).passthrough().parse(mcpRes.result)
        }

        const skillsRes = await client.call('skills.discover', {})
        expect(skillsRes.ok).toBe(true)
        if (skillsRes.ok) {
          z.object({ skills: z.array(z.unknown()) }).passthrough().parse(skillsRes.result)
        }

        const termRes = await client.call('terminal.list', {})
        expect(termRes.ok).toBe(true)
        if (termRes.ok) {
          z.object({ terminals: z.array(z.unknown()) }).parse(termRes.result)
        }

        // 6. Real subscription snapshot over live Rust backend.
        const subFrames: unknown[] = []
        const sub = await client.subscribe('accounts.subscribe', {}, {
          onResponse: (r) => {
            if (r.ok) subFrames.push(r.result)
          }
        })
        sub.unsubscribe()
        expect(subFrames.length).toBe(1)
        z.object({ type: z.literal('snapshot'), snapshot: AccountsListContractSchema }).parse(subFrames[0])
      } finally {
        child.kill('SIGTERM')
        fs.rmSync(tmpRoot, { recursive: true, force: true })
      }
    },
    30_000
  )
})

describe('P-IDE-01 resolveWorktreeId and P-RPC-01 binary framing', () => {
  it('resolves id:<projectId>::<path>, <projectId>::<path>, object selectors, paths, and direct UUIDs with lazy refresh', async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const baseTransport = createTypedMockTransport()
    const spyTransport: HarpiaTransport = {
      ...baseTransport,
      call: async <TResult,>(method: string, params?: unknown): Promise<TResult> => {
        calls.push({ method, params })
        return baseTransport.call<TResult>(method, params)
      }
    }

    // Fresh client with cold workspace cache: must lazily populate from workspace.list.
    const client = new HarpiaRuntimeClient({
      transport: spyTransport,
      environmentId: 'harpia-local'
    })

    expect(await client.resolveWorktreeId({ worktree: 'id:proj-1::/tmp/demo' })).toBe('ws-1')
    expect(await client.resolveWorktreeId({ worktree: 'proj-1::/tmp/demo' })).toBe('ws-1')
    expect(await client.resolveWorktreeId({ worktree: 'id:proj-1::/tmp/demo/' })).toBe('ws-1')
    expect(await client.resolveWorktreeId({ worktree: { id: 'proj-1::/tmp/demo' } })).toBe('ws-1')
    expect(await client.resolveWorktreeId({ worktree: { id: 'id:proj-1::/tmp/demo' } })).toBe('ws-1')
    expect(await client.resolveWorktreeId({ workspaceId: 'ws-1' })).toBe('ws-1')
    expect(await client.resolveWorktreeId({ worktree: 'id:ws-direct-uuid' })).toBe('ws-direct-uuid')
    expect(await client.resolveWorktreeId({ worktreePath: '/tmp/demo' })).toBe('ws-1')
    expect(await client.resolveWorktreeId({ repoPath: '/tmp/demo/src/index.ts' })).toBe('ws-1')
    // Prefix boundary check: /tmp/demo2 MUST NOT match /tmp/demo.
    expect(await client.resolveWorktreeId({ repoPath: '/tmp/demo2/src/index.ts' })).toBeNull()
    // Unknown composite ID MUST NOT leak raw composite string as a workspaceId.
    expect(await client.resolveWorktreeId({ worktree: 'id:proj-unknown::/tmp/nowhere' })).toBeNull()

    // Extended RPC call with Orca composite selector translates to real workspace UUID.
    const historyRes = await client.call('git.history', {
      worktree: 'id:proj-1::/tmp/demo',
      limit: 5
    })
    expect(historyRes.ok).toBe(true)
    const gitLogCall = calls.find((c) => c.method === 'git.log')
    expect(gitLogCall?.params).toMatchObject({ workspaceId: 'ws-1' })
  })

  it('decodes BinaryFrame.payload in terminal.subscribe without passing the BinaryFrame object to TextDecoder', async () => {
    const handlers = new Map<number, (frame: BinaryFrame) => void>()
    const baseTransport = createTypedMockTransport()
    const binaryTransport: HarpiaTransport = {
      ...baseTransport,
      subscribeBinary: (channelId, handler) => {
        handlers.set(channelId, handler)
        return () => {
          handlers.delete(channelId)
        }
      }
    }

    const client = new HarpiaRuntimeClient({
      transport: binaryTransport,
      environmentId: 'harpia-local'
    })

    const received: unknown[] = []
    const sub = await client.subscribe(
      'terminal.subscribe',
      { channelId: 7 },
      {
        onResponse: (resp) => {
          if (resp.ok) received.push(resp.result)
        }
      }
    )

    const emit = handlers.get(7)
    expect(emit).toBeDefined()
    emit?.({
      channelId: 7,
      opcode: BinaryOpcode.Data,
      payload: new TextEncoder().encode('hello from pty\n')
    })

    expect(received).toEqual([{ type: 'data', data: 'hello from pty\n' }])
    sub.unsubscribe()
    expect(handlers.has(7)).toBe(false)
  })
})
