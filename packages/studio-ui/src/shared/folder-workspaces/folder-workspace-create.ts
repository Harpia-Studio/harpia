import type { FolderWorkspace } from './folder-workspace-types'
import type { CreateWorktreeArgs, CreateWorktreeResult } from '../worktree/create-types'
import type { WorktreeStartupLaunch } from '../worktree/creation/launch-types'
import type { TuiAgent } from '../agent-launch/catalog/tui-agent'
import type { AgentLaunchPreferences } from '../agent-session/lifecycle/operations/agent-session-host-authority'

export type FolderWorkspaceCreateInput = {
  projectGroupId: string
  /** Renderer correlation id: main tags `folderWorkspaceCreate:progress` events with it. */
  creationId?: string
  name?: string
  folderPath?: string | null
  /** Makes a multi-repo workspace: a new folder from the group's template holding one worktree per
   * project. Requires the group's repoWorkspaces to be enabled; refuses folderPath. */
  repoIds?: string[]
  connectionId?: string | null
  linkedTask?: FolderWorkspace['linkedTask']
  linkedItems?: FolderWorkspace['linkedItems']
  linkedTaskSourceContext?: FolderWorkspace['linkedTaskSourceContext']
  createdWithAgent?: TuiAgent
  pendingFirstAgentMessageRename?: boolean
  agentLaunchMode?: 'structured'
  startupCommand?: string
  startupEnv?: Record<string, string>
  startupLaunchConfig?: WorktreeStartupLaunch['launchConfig']
  startupCommandDelivery?: WorktreeStartupLaunch['startupCommandDelivery']
  startupAgent?: TuiAgent
  startupPrompt?: string
  startupDraft?: string
  startupAgentArgs?: string | null
  startupSessionOptions?: Record<string, string>
  startupLaunchPreferences?: AgentLaunchPreferences
  launchSource?: string
} & Pick<CreateWorktreeArgs, 'setupDecision' | 'approvedSetupHash' | 'approvedSetupHashes'>

export type FolderWorkspaceCreateResult = {
  folderWorkspace: FolderWorkspace
} & Pick<
  CreateWorktreeResult,
  'setup' | 'setupReceipt' | 'startupTerminal' | 'warning' | 'setupTrustMismatch'
>

/** Phase main reports while it builds a multi-repo workspace. */
export type FolderWorkspaceCreateProgress =
  | { phase: 'creating-folder' }
  /** `done` projects have their worktree; the next one is being created. */
  | { phase: 'creating-worktrees'; done: number; total: number }
  | { phase: 'running-setup'; folderWorkspaceId: string }

export type FolderWorkspaceCreateProgressEvent = {
  creationId: string
} & FolderWorkspaceCreateProgress
