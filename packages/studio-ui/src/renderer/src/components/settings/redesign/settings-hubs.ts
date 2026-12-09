import type { ComponentType } from 'react'
import type { LucideProps } from 'lucide-react'
import {
  Bot,
  Cable,
  Cpu,
  FlaskConical,
  Palette,
  Rocket,
  Shield,
  Terminal,
  TerminalSquare,
  Workflow
} from 'lucide-react'
import type { SettingsNavSection } from '../navigation/settings-navigation-types'

export type SettingsHubId =
  | 'quick-setup'
  | 'ai-agents'
  | 'harpia-cli'
  | 'workspace-dev'
  | 'security-privacy'
  | 'interface-chat'
  | 'automation-sharing'
  | 'remote-mobile'
  | 'system-labs'
  | 'logs-metrics'

export type SettingsHubDefinition = {
  id: SettingsHubId
  title: string
  shortTitle: string
  description: string
  icon: ComponentType<LucideProps>
  /** Ordered legacy section IDs consolidated under this hub. */
  sectionIds: readonly string[]
  /** Default legacy section ID opened when entering Detail mode. */
  defaultDetailSectionId?: string
}

export const SETTINGS_HUB_DEFINITIONS: readonly SettingsHubDefinition[] = [
  {
    id: 'quick-setup',
    title: 'Quick Setup',
    shortTitle: 'Quick Setup',
    description: 'Configure your default AI agent, workspace, git workflow, and privacy in one place.',
    icon: Rocket,
    sectionIds: ['setup-guide'],
    defaultDetailSectionId: 'setup-guide'
  },
  {
    id: 'ai-agents',
    title: 'AI & Agents',
    shortTitle: 'AI & Agents',
    description: 'Default coding agents, provider accounts, global rules, MCP servers, memory, and voice.',
    icon: Bot,
    sectionIds: [
      'agents',
      'accounts',
      'global-rules',
      'mcp-servers',
      'ai-memory',
      'orchestration',
      'computer-use',
      'voice'
    ],
    defaultDetailSectionId: 'agents'
  },
  {
    id: 'workspace-dev',
    title: 'Workspace & Dev',
    shortTitle: 'Workspace',
    description: 'General defaults, terminal, quick commands, Git & source control, browser, and cleanup.',
    icon: TerminalSquare,
    sectionIds: [
      'general',
      'terminal',
      'quick-commands',
      'git',
      'workspace-cleanup',
      'browser',
      'mobile-emulator',
      'floating-workspace'
    ],
    defaultDetailSectionId: 'general'
  },
  {
    id: 'security-privacy',
    title: 'Security & Privacy',
    shortTitle: 'Security',
    description: 'Secrets & Vault, CLI credentials, API keys, OS sandbox, permissions, and telemetry.',
    icon: Shield,
    sectionIds: ['api-keys', 'privacy', 'developer-permissions'],
    defaultDetailSectionId: 'api-keys'
  },
  {
    id: 'interface-chat',
    title: 'Interface & Chat',
    shortTitle: 'Interface',
    description: 'Theme, appearance, chat UI behavior, input, notifications, shortcuts, and usage stats.',
    icon: Palette,
    sectionIds: ['appearance', 'chat', 'input', 'notifications', 'shortcuts', 'stats'],
    defaultDetailSectionId: 'appearance'
  },
  {
    id: 'automation-sharing',
    title: 'Automation & Sharing',
    shortTitle: 'Automation',
    description: 'Scheduled automations, integrations, task sources, artifacts, skills, and session search.',
    icon: Workflow,
    sectionIds: [
      'automations',
      'integrations',
      'tasks',
      'linear',
      'artifacts',
      'share-skills',
      'shared-links',
      'session-history',
      'hour-tracking'
    ],
    defaultDetailSectionId: 'automations'
  },
  {
    id: 'remote-mobile',
    title: 'Remote & Mobile',
    shortTitle: 'Remote',
    description: 'SSH hosts, remote Harpia servers, mobile companion, and account sync.',
    icon: Cable,
    sectionIds: ['ssh', 'servers', 'mobile', 'orca-account'],
    defaultDetailSectionId: 'ssh'
  },
  {
    id: 'system-labs',
    title: 'System & Labs',
    shortTitle: 'System',
    description: 'Advanced compatibility options, plugins, experimental flags, and developer tools.',
    icon: FlaskConical,
    sectionIds: ['advanced', 'plugins', 'experimental', 'dev'],
    defaultDetailSectionId: 'advanced'
  }
]

const SECTION_TO_HUB_MAP = new Map<string, SettingsHubId>()
for (const hub of SETTINGS_HUB_DEFINITIONS) {
  for (const sectionId of hub.sectionIds) {
    SECTION_TO_HUB_MAP.set(sectionId, hub.id)
  }
}

export function resolveHubIdForSection(sectionId: string): SettingsHubId | null {
  if (sectionId === 'quick-setup') {
    return 'quick-setup'
  }
  if (sectionId === 'harpia-cli' || sectionId === 'cli') {
    return 'harpia-cli'
  }
  return SECTION_TO_HUB_MAP.get(sectionId) ?? null
}

export function isProjectOrBotSection(sectionId: string): boolean {
  return (
    sectionId === 'project-settings' ||
    sectionId.startsWith('repo-') ||
    sectionId.startsWith('group-') ||
    sectionId.startsWith('bot-')
  )
}

export const CLI_MCP_HUB_DEFINITION: SettingsHubDefinition = {
  id: 'harpia-cli',
  title: 'CLI & MCP',
  shortTitle: 'CLI & MCP',
  description:
    'Control Harpia via CLI and native MCP server with live usage audit logs, fail-closed policy tiers, 2FA modal approvals, and zero-plaintext secrets.',
  icon: Terminal,
  sectionIds: []
}

export function getHubById(hubId: SettingsHubId): SettingsHubDefinition {
  if (hubId === 'harpia-cli') {
    return CLI_MCP_HUB_DEFINITION
  }
  return SETTINGS_HUB_DEFINITIONS.find((h) => h.id === hubId) ?? SETTINGS_HUB_DEFINITIONS[0]
}

export function getAvailableSectionsForHub(
  hubId: SettingsHubId,
  allNavSections: readonly SettingsNavSection[]
): SettingsNavSection[] {
  const hub = getHubById(hubId)
  const byId = new Map(allNavSections.map((section) => [section.id, section] as const))
  return hub.sectionIds
    .map((id) => byId.get(id))
    .filter((section): section is SettingsNavSection => section !== undefined)
}

export const HUB_ICON_FALLBACK = Cpu
