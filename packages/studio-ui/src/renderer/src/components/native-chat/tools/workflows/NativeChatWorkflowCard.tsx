import { memo, useContext, useMemo, useState } from 'react'
import {
  Check,
  ChevronRight,
  Circle,
  Loader2,
  ScrollText,
  Workflow,
  X
} from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useNow } from '@/lib/window-activity/use-now'
import type {
  NativeChatWorkflowAgent,
  NativeChatWorkflowPhase,
  NativeChatWorkflowSnapshot
} from '../../../../../../shared/native-chat/tools/native-chat-workflow'
import { formatNativeChatDuration } from '../../../../../../shared/native-chat/transcript/turns/native-chat-turn-status'
import { NativeChatExpandable } from '../../messages/disclosure/NativeChatExpandable'
import { useNativeChatDisclosure } from '../../messages/disclosure/native-chat-disclosure-store'
import { NativeChatTranscriptScrollContext } from '../../viewport/scroll/native-chat-transcript-scroll-context'

function WorkflowElapsed({
  startedAt,
  settledAt,
  durationSeconds,
  running
}: {
  startedAt?: number
  settledAt?: number
  durationSeconds?: number
  running: boolean
}): React.JSX.Element | null {
  const now = useNow(1_000, running && startedAt !== undefined)
  if (!running && typeof durationSeconds === 'number') {
    return <>{formatNativeChatDuration(Math.max(0, durationSeconds))}</>
  }
  if (startedAt === undefined) return null
  if (!running && settledAt === undefined) return null
  const end = running ? now : (settledAt ?? now)
  return <>{formatNativeChatDuration(Math.max(0, (end - startedAt) / 1000))}</>
}

/** Static status mark for rows/tabs so only the card header animates (max 1 spinner per card). */
function StaticStatusIcon({
  status
}: {
  status: 'pending' | 'running' | 'working' | 'done' | 'completed' | 'failed' | 'cancelled'
}): React.JSX.Element {
  if (status === 'running' || status === 'working') {
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center">
        <span aria-hidden className="size-2 rounded-full bg-[#D9531E]" />
      </span>
    )
  }
  if (status === 'done' || status === 'completed') {
    return <Check aria-hidden className="size-3.5 shrink-0 text-emerald-500" />
  }
  if (status === 'failed' || status === 'cancelled') {
    return <X aria-hidden className="size-3.5 shrink-0 text-destructive" />
  }
  return <Circle aria-hidden className="size-3 shrink-0 text-chat-foreground-faint/60" />
}

const PhaseSidebarTab = memo(function PhaseSidebarTab({
  phase,
  selected,
  onSelect
}: {
  phase: NativeChatWorkflowPhase
  selected: boolean
  onSelect: (phaseName: string) => void
}): React.JSX.Element {
  const doneCount = phase.agents.filter((a) => a.state === 'done').length
  const countLabel = phase.agents.length > 0 ? `${doneCount}/${phase.agents.length}` : '-'

  return (
    <button
      type="button"
      onClick={() => onSelect(phase.name)}
      aria-pressed={selected}
      className={cn(
        'flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        selected
          ? 'border-chat-code-border bg-chat-code-surface text-chat-foreground font-medium'
          : 'border-transparent bg-transparent text-chat-foreground-faint hover:bg-chat-code-surface/60 hover:text-chat-foreground'
      )}
    >
      <StaticStatusIcon status={phase.status} />
      <span className="min-w-0 flex-1 truncate" title={phase.name}>
        {phase.name}
      </span>
      <span className="shrink-0 font-mono text-[11px] tabular-nums text-chat-foreground-faint">
        {countLabel}
      </span>
    </button>
  )
})

const InspectorAgentRow = memo(function InspectorAgentRow({
  agent
}: {
  agent: NativeChatWorkflowAgent
}): React.JSX.Element {
  const stateLabel =
    agent.state === 'working'
      ? 'running'
      : agent.state === 'done'
        ? 'done'
        : agent.state === 'cancelled'
          ? 'cancelled'
          : 'failed'

  return (
    <div className="flex min-w-0 items-start gap-2 rounded-md border border-chat-code-border/70 bg-chat-pane/70 px-2.5 py-1.5 text-xs">
      <span className="mt-0.5 flex shrink-0 items-center">
        <StaticStatusIcon status={agent.state} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-chat-foreground" title={agent.role}>
            {agent.role}
          </span>
          <span className="shrink-0 rounded bg-chat-code-border/60 px-1 py-0.25 font-mono text-[10px] text-chat-foreground-faint">
            {agent.agentType}
          </span>
        </div>
        {agent.result ? (
          <p className="mt-0.5 line-clamp-2 font-mono text-[11px] text-chat-foreground-faint [overflow-wrap:anywhere]">
            {agent.result}
          </p>
        ) : null}
      </div>
      <span
        className={cn(
          'ml-auto shrink-0 font-mono text-[11px]',
          agent.state === 'failed'
            ? 'text-destructive'
            : agent.state === 'working'
              ? 'text-[#D9531E]'
              : 'text-chat-foreground-faint'
        )}
      >
        {stateLabel}
      </span>
    </div>
  )
})

export const NativeChatWorkflowCard = memo(function NativeChatWorkflowCard({
  workflow
}: {
  workflow: NativeChatWorkflowSnapshot
}): React.JSX.Element {
  const isRunning = workflow.state === 'running'
  const isFailed = workflow.state === 'failed'
  const [pinnedPhaseName, setPinnedPhaseName] = useState<string | null>(null)
  const logsDisclosure = useNativeChatDisclosure(`workflow-logs:${workflow.callId}`, false)
  const transcriptScroll = useContext(NativeChatTranscriptScrollContext)

  const hasPhases = workflow.phases.length > 0
  const activePhase: NativeChatWorkflowPhase | null = hasPhases
    ? (workflow.phases.find((p) => p.name === pinnedPhaseName) ??
      workflow.phases.find((p) => p.name === workflow.currentPhase) ??
      workflow.phases.find((p) => p.status === 'running') ??
      workflow.phases[0] ??
      null)
    : null

  const visibleAgents = activePhase ? activePhase.agents : workflow.agents
  const hasLogsOrOutput = workflow.logs.length > 0 || Boolean(workflow.output)
  const joinedLogs = useMemo(() => workflow.logs.join('\n'), [workflow.logs])
  const logFileName = workflow.logPath ? workflow.logPath.split(/[\\/]/).pop() : null
  const stateLabel = isRunning ? 'Running' : isFailed ? 'Failed' : 'Completed'

  return (
    <div
      data-native-chat-workflow-card
      data-workflow-state={workflow.state}
      className="min-w-0 overflow-hidden rounded-[10px] border border-chat-code-border bg-chat-code-surface/55 font-sans text-sm"
    >
      {/* Header: single animated spinner max per card */}
      <div className="flex min-w-0 items-center gap-2 border-b border-chat-code-border/80 bg-chat-pane/50 px-3 py-2">
        <span className="flex size-4 shrink-0 items-center justify-center">
          {isRunning ? (
            <Loader2 aria-hidden className="size-3.5 animate-spin text-[#D9531E]" />
          ) : isFailed ? (
            <X aria-hidden className="size-3.5 text-destructive" />
          ) : (
            <Workflow aria-hidden className="size-3.5 text-emerald-500" />
          )}
        </span>
        <span
          className="min-w-0 truncate font-medium text-chat-foreground"
          title={workflow.description}
        >
          {workflow.description}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-xs tabular-nums text-chat-foreground-faint">
          <span>{stateLabel}</span>
          <WorkflowElapsed
            startedAt={workflow.startedAt}
            settledAt={workflow.settledAt}
            durationSeconds={workflow.durationSeconds}
            running={isRunning}
          />
        </span>
      </div>

      {/* Phase Split Inspector body */}
      <div
        className={cn(
          'grid min-w-0',
          hasPhases ? 'grid-cols-1 sm:grid-cols-[172px_minmax(0,1fr)]' : 'grid-cols-1'
        )}
      >
        {hasPhases ? (
          <div
            role="tablist"
            aria-label="Workflow phases"
            className="flex flex-col gap-0.5 border-b border-chat-code-border/70 bg-chat-pane/35 p-2 sm:border-b-0 sm:border-r"
          >
            {workflow.phases.map((phase, idx) => (
              <PhaseSidebarTab
                key={`${phase.name}:${idx}`}
                phase={phase}
                selected={activePhase?.name === phase.name}
                onSelect={setPinnedPhaseName}
              />
            ))}
          </div>
        ) : null}

        <div className="flex min-w-0 flex-col gap-2 p-3">
          {activePhase ? (
            <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium text-chat-foreground">{activePhase.name}</span>
              {logFileName ? (
                <span className="shrink-0 font-mono text-[11px] text-chat-foreground-faint">
                  {logFileName}
                </span>
              ) : null}
            </div>
          ) : null}

          {visibleAgents.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {visibleAgents.map((agent, idx) => (
                <InspectorAgentRow key={`${agent.id}:${idx}`} agent={agent} />
              ))}
            </div>
          ) : (
            <p className="text-xs text-chat-foreground-faint">
              {activePhase?.status === 'pending'
                ? isRunning
                  ? activePhase === workflow.phases[0]
                    ? 'Starting phase...'
                    : 'Waiting for previous phases to finish.'
                  : 'Not reached.'
                : isRunning
                  ? activePhase
                    ? `Running phase "${activePhase.name}"...`
                    : 'Starting workflow...'
                  : 'No agents recorded in this phase.'}
            </p>
          )}

          {hasLogsOrOutput ? (
            <div className="border-t border-chat-code-border/60 pt-1.5">
              <button
                type="button"
                aria-expanded={logsDisclosure.open}
                onClick={() => {
                  if (!logsDisclosure.open) {
                    transcriptScroll?.readerLeavesEnd()
                  }
                  logsDisclosure.setOpen(!logsDisclosure.open)
                }}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-xs text-chat-foreground-faint hover:text-chat-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ScrollText aria-hidden className="size-3 shrink-0" />
                <span>
                  {logsDisclosure.open ? 'Hide' : 'Show'} raw log
                  {workflow.logs.length > 0 ? ` (${workflow.logs.length} lines)` : ''}
                </span>
                <ChevronRight
                  aria-hidden
                  className={cn(
                    'ml-auto size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
                    logsDisclosure.open && 'rotate-90'
                  )}
                />
              </button>
              <NativeChatExpandable open={logsDisclosure.open}>
                <div
                  data-native-chat-code-content
                  className="mt-1.5 max-h-64 overflow-auto rounded-md border border-chat-code-border bg-chat-code-surface p-2 font-mono text-xs text-chat-foreground-faint scrollbar-sleek"
                >
                  {workflow.logs.length > 0 ? (
                    <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{joinedLogs}</pre>
                  ) : null}
                  {workflow.output ? (
                    <div
                      className={cn(
                        workflow.logs.length > 0 && 'mt-2 border-t border-chat-code-border pt-2'
                      )}
                    >
                      <div className="mb-1 text-[10px] uppercase tracking-wider text-chat-foreground-faint/70">
                        Output
                      </div>
                      <pre
                        className={cn(
                          'whitespace-pre-wrap [overflow-wrap:anywhere]',
                          isFailed ? 'text-destructive' : 'text-chat-foreground'
                        )}
                      >
                        {workflow.output}
                      </pre>
                    </div>
                  ) : null}
                </div>
              </NativeChatExpandable>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
})
