import type { ComponentType } from 'react'
import type { LucideProps } from 'lucide-react'
import {
  Bot,
  Brain,
  Cable,
  Cpu,
  FlaskConical,
  KeyRound,
  Keyboard,
  Monitor,
  Palette,
  Plug,
  Radio,
  Rocket,
  ScrollText,
  Shield,
  ShieldCheck,
  Terminal,
  TerminalSquare,
  Workflow
} from 'lucide-react'
import type { SettingsNavSection } from '../navigation/settings-navigation-types'
import {
  HARPIA_MVP_FEATURES,
  HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS,
  isSettingsSectionVisibleInMvp
} from './harpia-mvp-features'

export {
  HARPIA_MVP_FEATURES,
  HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS,
  isSettingsSectionVisibleInMvp
}

export type SettingsHubId =
  | 'quick-setup'
  | 'harpia-hub'
  | 'design-studio'
  | 'harpia-cli'
  | 'mcp-plugins'
  | 'secrets-vault'
  | 'agent-policy'
  | 'ai-memory'
  | 'global-rules'
  | 'orchestration'
  | 'agent-tools'
  | 'ai-agents'
  | 'workspace-dev'
  | 'interface-chat'
  | 'shortcuts'
  | 'automation-sharing'
  | 'security-privacy'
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

/** Exclusive Harpia platform features shown in their own top section above Configuration. */
export const HARPIA_FEATURE_HUBS: readonly SettingsHubDefinition[] = [
  {
    id: 'secrets-vault',
    title: 'Secrets & Vault',
    shortTitle: 'Secrets & Vault',
    description: 'Zero-plaintext CLI Vault, scoped secrets, API keys, and OS Secret Shield.',
    icon: KeyRound,
    sectionIds: ['api-keys'],
    defaultDetailSectionId: 'api-keys'
  },
  {
    id: 'agent-policy',
    title: 'Agent Policy Gate',
    shortTitle: 'Policy Gate',
    description:
      'Trust Pyramid guardrails, allowed Markdown & temp paths, live approval modals, and agent hooks.',
    icon: ShieldCheck,
    sectionIds: ['agent-policy'],
    defaultDetailSectionId: 'agent-policy'
  },
  {
    id: 'ai-memory',
    title: 'AI Memory',
    shortTitle: 'AI Memory',
    description: 'Persistent cross-session project wiki, decisions, and session handoffs.',
    icon: Brain,
    sectionIds: ['ai-memory'],
    defaultDetailSectionId: 'ai-memory'
  },
  {
    id: 'global-rules',
    title: 'Global Rules',
    shortTitle: 'Global Rules',
    description: 'One shared rules file synced to every installed coding agent.',
    icon: ScrollText,
    sectionIds: ['global-rules'],
    defaultDetailSectionId: 'global-rules'
  },
  {
    id: 'orchestration',
    title: 'Orchestration',
    shortTitle: 'Orchestration',
    description: 'Coordinate multiple coding agents across handoffs, phases, and parallel worktrees.',
    icon: Workflow,
    sectionIds: ['orchestration'],
    defaultDetailSectionId: 'orchestration'
  },
  {
    id: 'mcp-plugins',
    title: 'MCP & Plugins',
    shortTitle: 'MCP & Plugins',
    description: 'Plugins, skill repositories, and external MCP servers across all agents.',
    icon: Plug,
    sectionIds: []
  },
  {
    id: 'agent-tools',
    title: 'Agent Tools',
    shortTitle: 'Agent Tools',
    description: 'Embedded browser over CDP, background Computer Use, and mobile emulators.',
    icon: Monitor,
    sectionIds: ['browser', 'computer-use', 'mobile-emulator'],
    defaultDetailSectionId: 'browser'
  },
  {
    id: 'harpia-hub',
    title: 'Harpia Hub',
    shortTitle: 'Harpia Hub',
    description:
      'Harpia Hub Collab, Post-Quantum Harpia Hub Server hosting, team invites, and standalone server downloads.',
    icon: Radio,
    sectionIds: ['harpia-hub'],
    defaultDetailSectionId: 'harpia-hub'
  },
  {
    id: 'design-studio',
    title: 'Design & DB Studio',
    shortTitle: 'Design & DB',
    description:
      'Native UI Studio (Show, Explore, Design, Motion, Review, QA) and Database Diagrams with Before/After schema diffing.',
    icon: Palette,
    sectionIds: ['design-studio'],
    defaultDetailSectionId: 'design-studio'
  },
  {
    id: 'harpia-cli',
    title: 'Harpia CLI',
    shortTitle: 'Harpia CLI',
    description: 'Control Harpia headless from your terminal or AI agents via CLI and native MCP.',
    icon: Terminal,
    sectionIds: []
  }
]

/** Standard application configuration hubs (zero overlap with Harpia Features). */
export const SETTINGS_HUB_DEFINITIONS: readonly SettingsHubDefinition[] = [
  {
    id: 'quick-setup',
    title: 'Quick Setup',
    shortTitle: 'Quick Setup',
    description: 'Configure your default AI agent, workspace, and git workflow in one place.',
    icon: Rocket,
    sectionIds: ['setup-guide'],
    defaultDetailSectionId: 'setup-guide'
  },
  {
    id: 'ai-agents',
    title: 'AI & Agents',
    shortTitle: 'AI & Agents',
    description: 'Default coding agents, provider accounts, and voice input.',
    icon: Bot,
    sectionIds: ['agents', 'accounts', 'voice'],
    defaultDetailSectionId: 'agents'
  },
  {
    id: 'workspace-dev',
    title: 'Workspace & Dev',
    shortTitle: 'Workspace',
    description: 'General defaults, terminal, quick commands, Git, cleanup, and floating windows.',
    icon: TerminalSquare,
    sectionIds: [
      'general',
      'terminal',
      'quick-commands',
      'git',
      'workspace-cleanup',
      'floating-workspace'
    ],
    defaultDetailSectionId: 'general'
  },
  {
    id: 'interface-chat',
    title: 'Interface & Chat',
    shortTitle: 'Interface',
    description: 'Theme, scale, chat behavior, input, notifications, and usage stats.',
    icon: Palette,
    sectionIds: ['appearance', 'chat', 'input', 'notifications', 'stats'],
    defaultDetailSectionId: 'appearance'
  },
  {
    id: 'shortcuts',
    title: 'Keyboard Shortcuts',
    shortTitle: 'Shortcuts',
    description: 'Search, inspect, and customize global, workspace, terminal, and editor hotkeys.',
    icon: Keyboard,
    sectionIds: ['shortcuts'],
    defaultDetailSectionId: 'shortcuts'
  },
  {
    id: 'automation-sharing',
    title: 'Automation & Sharing',
    shortTitle: 'Automation',
    description: 'Scheduled automations, integrations, task sources, Linear, artifacts, and history.',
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
    id: 'security-privacy',
    title: 'Security & Privacy',
    shortTitle: 'Security',
    description: 'Managed Sudo, privacy controls, telemetry, and developer permissions.',
    icon: Shield,
    sectionIds: ['managed-sudo', 'privacy', 'developer-permissions'],
    defaultDetailSectionId: 'managed-sudo'
  },
  {
    id: 'remote-mobile',
    title: 'Remote & SSH',
    shortTitle: 'Remote',
    description: 'SSH hosts and remote development workspaces.',
    icon: Cable,
    sectionIds: ['ssh', 'servers', 'mobile', 'orca-account'],
    defaultDetailSectionId: 'ssh'
  },
  {
    id: 'system-labs',
    title: 'System & Labs',
    shortTitle: 'System',
    description: 'Advanced compatibility options, experimental flags, and developer tools.',
    icon: FlaskConical,
    sectionIds: ['advanced', 'experimental', 'dev'],
    defaultDetailSectionId: 'advanced'
  }
]

const ALL_HUB_DEFINITIONS: readonly SettingsHubDefinition[] = [
  ...SETTINGS_HUB_DEFINITIONS,
  ...HARPIA_FEATURE_HUBS
]

const SECTION_TO_HUB_MAP = new Map<string, SettingsHubId>()
for (const hub of ALL_HUB_DEFINITIONS) {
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
  if (sectionId === 'mcp-servers' || sectionId === 'plugins' || sectionId === 'mcp-plugins') {
    return 'mcp-plugins'
  }
  if (sectionId === 'secrets') {
    return 'secrets-vault'
  }
  if (sectionId === 'shortcuts' || sectionId === 'keybindings') {
    return 'shortcuts'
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

export function getHubById(hubId: SettingsHubId): SettingsHubDefinition {
  return ALL_HUB_DEFINITIONS.find((h) => h.id === hubId) ?? SETTINGS_HUB_DEFINITIONS[0]
}

export function getAvailableSectionsForHub(
  hubId: SettingsHubId,
  allNavSections: readonly SettingsNavSection[]
): SettingsNavSection[] {
  const hub = getHubById(hubId)
  const byId = new Map(allNavSections.map((section) => [section.id, section] as const))
  return hub.sectionIds
    .filter((id) => isSettingsSectionVisibleInMvp(id))
    .map((id) => byId.get(id))
    .filter((section): section is SettingsNavSection => section !== undefined)
}

export const HUB_ICON_FALLBACK = Cpu
