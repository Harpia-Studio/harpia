import { useCallback, useEffect, useState } from 'react'
import {
  ArrowUpRight,
  Brain,
  Check,
  Cloud,
  KeyRound,
  ListTodo,
  Loader2,
  Monitor,
  Plug,
  Puzzle,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Smartphone,
  Blocks,
  Terminal,
  Ticket,
  Workflow
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import type { SettingsHubId } from '../redesign/settings-hubs'

type SkillCapabilitySpec = {
  skillName: string
  title: string
  description: string
  icon: typeof Workflow
  hubId: SettingsHubId
  sectionId: string
}

const BUNDLED_SKILL_CAPABILITIES: readonly SkillCapabilitySpec[] = [
  {
    skillName: 'orchestration',
    title: 'Agent Orchestration',
    description:
      'Coordinate multiple coding agents across handoffs, sequential phases, and parallel Git worktrees.',
    icon: Workflow,
    hubId: 'ai-agents',
    sectionId: 'orchestration'
  },
  {
    skillName: 'orca-cli',
    title: 'CLI & Embedded Browser',
    description:
      'Drive worktrees, terminals, automations, and the embedded browser over CDP from agents.',
    icon: Terminal,
    hubId: 'workspace-dev',
    sectionId: 'browser'
  },
  {
    skillName: 'orca-cli-vault',
    title: 'CLI Vault & Secret Shield',
    description:
      'Run authenticated CLIs (aws, gh, gcloud, sentry), sealed secrets, and API keys without exposing tokens.',
    icon: ShieldCheck,
    hubId: 'security-privacy',
    sectionId: 'api-keys'
  },
  {
    skillName: 'orca-computer-use',
    title: 'Computer Use',
    description:
      'Inspect accessibility trees and interact with native desktop windows in the background.',
    icon: Monitor,
    hubId: 'ai-agents',
    sectionId: 'computer-use'
  },
  {
    skillName: 'orca-emulator',
    title: 'Mobile Emulator (iOS)',
    description:
      'Inspect, drive, and screenshot iOS simulators directly from your coding agents.',
    icon: Smartphone,
    hubId: 'workspace-dev',
    sectionId: 'mobile-emulator'
  },
  {
    skillName: 'orca-emulator-android',
    title: 'Mobile Emulator (Android)',
    description:
      'Inspect, drive, and screenshot Android emulators directly from your coding agents.',
    icon: Smartphone,
    hubId: 'workspace-dev',
    sectionId: 'mobile-emulator'
  },
  {
    skillName: 'orca-linear',
    title: 'Linear Tickets',
    description:
      'Read linked Linear issues, move tickets through workflow states, and post updates from agents.',
    icon: ListTodo,
    hubId: 'automation-sharing',
    sectionId: 'linear'
  },
  {
    skillName: 'orca-jira',
    title: 'Jira Tickets',
    description:
      'Read Jira issues, inspect sprints, and post progress updates from your coding agents.',
    icon: Ticket,
    hubId: 'automation-sharing',
    sectionId: 'tasks'
  },
  {
    skillName: 'orca-per-workspace-env',
    title: 'Ephemeral VMs',
    description:
      'Scaffold, build, and validate isolated per-workspace cloud VM environments.',
    icon: Cloud,
    hubId: 'system-labs',
    sectionId: 'experimental'
  },
  {
    skillName: 'orca-plugin-authoring',
    title: 'Plugin Authoring',
    description:
      'Guide agents to scaffold, test, and package custom Harpia plugins and skills.',
    icon: Puzzle,
    hubId: 'mcp-plugins',
    sectionId: 'plugins'
  }
]

const CORE_MODULES: readonly {
  id: string
  title: string
  description: string
  icon: typeof Terminal
  target: { kind: 'hub'; hubId: SettingsHubId } | { kind: 'detail'; hubId: SettingsHubId; sectionId: string }
}[] = [
  {
    id: 'cli-mcp',
    title: 'CLI & MCP Control',
    description: '229 CLI subcommands, 40 MCP tools, and 10 resources with fail-closed policy tiers.',
    icon: Terminal,
    target: { kind: 'hub', hubId: 'harpia-cli' }
  },
  {
    id: 'mcp-servers',
    title: 'MCP & Plugins',
    description: 'Manage external MCP servers and plugin repositories for your coding agents.',
    icon: Plug,
    target: { kind: 'hub', hubId: 'mcp-plugins' }
  },
  {
    id: 'ai-memory',
    title: 'AI Memory',
    description: 'Persistent cross-session project wiki, decisions, and session handoffs.',
    icon: Brain,
    target: { kind: 'detail', hubId: 'ai-agents', sectionId: 'ai-memory' }
  },
  {
    id: 'global-rules',
    title: 'Global Rules',
    description: 'Standing engineering and workflow instructions applied to every agent.',
    icon: ScrollText,
    target: { kind: 'detail', hubId: 'ai-agents', sectionId: 'global-rules' }
  },
  {
    id: 'secrets-vault',
    title: 'Secrets & Sealed Vault',
    description: 'Zero-plaintext CLI Vault, scoped secrets, API keys, and OS Secret Shield.',
    icon: KeyRound,
    target: { kind: 'detail', hubId: 'security-privacy', sectionId: 'api-keys' }
  }
]

export function HarpiaCapabilitiesPage({
  onOpenHub,
  onOpenHubDetail
}: {
  onOpenHub: (hubId: SettingsHubId) => void
  onOpenHubDetail: (hubId: SettingsHubId, sectionId: string) => void
}): React.JSX.Element {
  const [installedSkills, setInstalledSkills] = useState<Set<string>>(() => new Set())
  const [planDigest, setPlanDigest] = useState<string>('')
  const [checking, setChecking] = useState(false)
  const [installingName, setInstallingName] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const checkSkills = useCallback(async () => {
    setChecking(true)
    setError(null)
    try {
      const plan = await window.api.skills.bundledPlan({
        names: BUNDLED_SKILL_CAPABILITIES.map((s) => s.skillName)
      })
      const next = new Set<string>()
      const entries = plan?.skills ?? []
      for (const entry of entries) {
        const allKept =
          Array.isArray(entry.ops) &&
          entry.ops.length > 0 &&
          entry.ops.every((op) => op.kind === 'keep')
        if (allKept) {
          next.add(entry.name)
        }
      }
      setPlanDigest(plan?.planDigest ?? '')
      setInstalledSkills(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    void checkSkills()
  }, [checkSkills])

  const installSkills = useCallback(
    async (names: string[], key: string) => {
      setInstallingName(key)
      setError(null)
      try {
        const freshPlan = await window.api.skills.bundledPlan({ names })
        await window.api.skills.bundledExecute({
          planDigest: freshPlan?.planDigest || planDigest,
          request: { names }
        })
        await checkSkills()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setInstallingName(null)
      }
    },
    [checkSkills, planDigest]
  )

  const missingSkillNames = BUNDLED_SKILL_CAPABILITIES.map((s) => s.skillName).filter(
    (name) => !installedSkills.has(name)
  )

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Blocks className="size-5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              Harpia Capabilities
            </h1>
          </div>
          <p className="text-sm text-muted-foreground">
            Enable built-in agent skills and configure every core Harpia feature from one place.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {missingSkillNames.length > 0 ? (
            <button
              type="button"
              disabled={installingName !== null}
              onClick={() => void installSkills(missingSkillNames, '__all__')}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
            >
              {installingName === '__all__' ? (
                <Loader2
                  className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <Blocks className="size-3.5" aria-hidden="true" />
              )}
              <span>Enable all ({missingSkillNames.length})</span>
            </button>
          ) : null}

          <button
            type="button"
            disabled={checking}
            onClick={() => void checkSkills()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
          >
            <RefreshCw
              aria-hidden="true"
              className={cn(
                'size-3.5',
                checking && 'motion-safe:animate-spin motion-reduce:animate-none'
              )}
            />
            <span>Re-check</span>
          </button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          {error}
        </div>
      ) : null}

      {/* Section 1: Bundled Harpia Skills */}
      <section className="space-y-3 rounded-xl border border-border bg-card/60 p-5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Built-in Agent Skills</h2>
            <p className="text-xs text-muted-foreground">
              One-click skills shipped with Harpia so your coding agents can orchestrate, browse,
              and control windows.
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {installedSkills.size}/{BUNDLED_SKILL_CAPABILITIES.length} enabled
          </span>
        </div>

        <div className="divide-y divide-border/70 rounded-lg border border-border bg-background/70">
          {BUNDLED_SKILL_CAPABILITIES.map((cap) => {
            const Icon = cap.icon
            const isInstalled = installedSkills.has(cap.skillName)
            const isInstalling =
              installingName === cap.skillName || installingName === '__all__'
            return (
              <div
                key={cap.skillName}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-[var(--harpia-rust-ink)]">
                    <Icon className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{cap.title}</span>
                      <span
                        className={cn(
                          'rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium',
                          isInstalled
                            ? 'border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]'
                            : 'border-border bg-muted/60 text-muted-foreground'
                        )}
                      >
                        {isInstalled ? 'Enabled' : 'Not enabled'}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">{cap.description}</p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {isInstalled ? (
                    <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground">
                      <Check className="size-3.5 text-[var(--harpia-rust-ink)]" aria-hidden="true" />
                      <span>Ready</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={installingName !== null}
                      onClick={() => void installSkills([cap.skillName], cap.skillName)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[var(--harpia-rust-fill)] px-3 py-1.5 text-xs font-semibold text-white outline-none motion-safe:transition-colors hover:bg-[var(--harpia-rust)] focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)] disabled:opacity-50"
                    >
                      {isInstalling ? (
                        <Loader2
                          className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : null}
                      <span>Enable</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() =>
                      cap.hubId === 'mcp-plugins'
                        ? onOpenHub('mcp-plugins')
                        : onOpenHubDetail(cap.hubId, cap.sectionId)
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground outline-none motion-safe:transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
                  >
                    <span>Configure</span>
                    <ArrowUpRight className="size-3" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </section>

      {/* Section 2: Core Built-in Modules */}
      <section className="space-y-3 rounded-xl border border-border bg-card/60 p-5">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Core Platform Modules</h2>
          <p className="text-xs text-muted-foreground">
            Always available out of the box. Open any module to fine-tune its configuration.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          {CORE_MODULES.map((mod) => {
            const Icon = mod.icon
            return (
              <button
                key={mod.id}
                type="button"
                onClick={() =>
                  mod.target.kind === 'hub'
                    ? onOpenHub(mod.target.hubId)
                    : onOpenHubDetail(mod.target.hubId, mod.target.sectionId)
                }
                className="group flex items-start justify-between gap-3 rounded-lg border border-border bg-background/70 p-3.5 text-left outline-none motion-safe:transition-colors hover:border-[var(--harpia-rust-ring)] hover:bg-background focus-visible:ring-2 focus-visible:ring-[var(--harpia-rust-ring)]"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-[var(--harpia-rust-ink)]">
                    <Icon className="size-3.5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-xs font-semibold text-foreground">{mod.title}</div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {mod.description}
                    </p>
                  </div>
                </div>
                <ArrowUpRight
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground motion-safe:transition-colors group-hover:text-[var(--harpia-rust-ink)]"
                  aria-hidden="true"
                />
              </button>
            )
          })}
        </div>
      </section>
    </div>
  )
}
