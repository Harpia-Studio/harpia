import { useId, useState } from "react";
import {
  CheckIcon,
  ChevronRightIcon,
  CircleIcon,
  ScrollTextIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { Plural, T, useGT, useMessages, Var } from "gt-react";
import type {
  AgentWorkflowAgent,
  AgentWorkflowPhase,
  AgentWorkflowSnapshot,
} from "@harpia/shared/agentWorkflow";
import { formatDuration } from "@harpia/shared/orchestrationTimingCopy";
import { cn } from "~/lib/utils";
import { useNowSecond } from "~/hooks/useNowSecond";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

/** Mounted only while the workflow runs so settled cards never subscribe to the 1s tick. */
function LiveWorkflowElapsed({ startedAt }: { readonly startedAt: number }) {
  const m = useMessages();
  const now = useNowSecond();
  return <>{formatDuration(Math.max(0, now - startedAt), m)}</>;
}

function WorkflowElapsed({
  startedAt,
  settledAt,
  durationSeconds,
  running,
}: {
  readonly startedAt: number | undefined;
  readonly settledAt: number | undefined;
  readonly durationSeconds: number | undefined;
  readonly running: boolean;
}) {
  const m = useMessages();
  if (!running && typeof durationSeconds === "number" && Number.isFinite(durationSeconds)) {
    return <>{formatDuration(Math.max(0, durationSeconds * 1_000), m)}</>;
  }
  if (startedAt === undefined) return null;
  if (running) return <LiveWorkflowElapsed startedAt={startedAt} />;
  if (settledAt === undefined) return null;
  return <>{formatDuration(Math.max(0, settledAt - startedAt), m)}</>;
}

/** Static status mark for rows/tabs so only the card header animates (max 1 spinner per card). */
function StaticStatusIcon({
  status,
}: {
  readonly status:
    | "pending"
    | "running"
    | "working"
    | "done"
    | "completed"
    | "failed"
    | "cancelled";
}) {
  if (status === "running" || status === "working") {
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center">
        <span aria-hidden className="size-2 rounded-full bg-primary" />
      </span>
    );
  }
  if (status === "done" || status === "completed") {
    return <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />;
  }
  if (status === "failed" || status === "cancelled") {
    return <XIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  }
  return <CircleIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/60" />;
}

function PhaseSidebarTab({
  id,
  controlsId,
  phase,
  selected,
  onSelect,
}: {
  readonly id: string;
  readonly controlsId: string;
  readonly phase: AgentWorkflowPhase;
  readonly selected: boolean;
  readonly onSelect: (phaseName: string) => void;
}) {
  const doneCount = phase.agents.filter((a) => a.state === "done").length;
  const countLabel = phase.agents.length > 0 ? `${doneCount}/${phase.agents.length}` : "-";

  return (
    <button
      id={id}
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls={controlsId}
      tabIndex={selected ? 0 : -1}
      onClick={() => onSelect(phase.name)}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected
          ? "border-primary/40 bg-primary/10 font-medium text-foreground"
          : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
      )}
    >
      <StaticStatusIcon status={phase.status} />
      <SharedTooltipTrigger
        render={<span className="min-w-0 flex-1 truncate" />}
        label={phase.name}
      >
        {phase.name}
      </SharedTooltipTrigger>
      <span
        className={cn(
          "shrink-0 font-mono text-2xs tabular-nums",
          selected ? "text-primary" : "text-muted-foreground",
        )}
      >
        {countLabel}
      </span>
    </button>
  );
}

function InspectorAgentRow({ agent }: { readonly agent: AgentWorkflowAgent }) {
  const gt = useGT();
  const stateLabel =
    agent.state === "working"
      ? gt({ context: "workflow agent status" })`running`
      : agent.state === "done"
        ? gt({ context: "workflow agent status" })`done`
        : agent.state === "cancelled"
          ? gt({ context: "workflow agent status" })`cancelled`
          : gt({ context: "workflow agent status" })`failed`;

  return (
    <div className="flex min-w-0 items-start gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs">
      <span className="mt-0.5 flex shrink-0 items-center">
        <StaticStatusIcon status={agent.state} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <SharedTooltipTrigger
            render={<span className="truncate font-medium text-foreground" />}
            label={agent.role}
          >
            {agent.role}
          </SharedTooltipTrigger>
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground">
            {agent.agentType}
          </span>
        </div>
        {agent.result ? (
          <p className="mt-0.5 line-clamp-2 font-mono text-2xs text-muted-foreground [overflow-wrap:anywhere]">
            {agent.result}
          </p>
        ) : null}
      </div>
      <span
        className={cn(
          "ml-auto shrink-0 font-mono text-2xs",
          agent.state === "failed"
            ? "text-destructive"
            : agent.state === "working"
              ? "text-primary"
              : "text-muted-foreground",
        )}
      >
        {stateLabel}
      </span>
    </div>
  );
}

export function AgentWorkflowCard({ workflow }: { readonly workflow: AgentWorkflowSnapshot }) {
  const gt = useGT();
  const idPrefix = useId();
  const isRunning = workflow.state === "running";
  const isFailed = workflow.state === "failed";
  const [pinnedPhaseName, setPinnedPhaseName] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);

  const hasPhases = workflow.phases.length > 0;
  const activePhase: AgentWorkflowPhase | null = hasPhases
    ? (workflow.phases.find((p) => p.name === pinnedPhaseName) ??
      workflow.phases.find((p) => p.name === workflow.currentPhase) ??
      workflow.phases.find((p) => p.status === "running") ??
      workflow.phases[0] ??
      null)
    : null;
  const activePhaseIndex = activePhase ? workflow.phases.indexOf(activePhase) : -1;
  const panelId = `${idPrefix}-phase-panel`;

  const visibleAgents = activePhase ? activePhase.agents : workflow.agents;
  const visibleLogs = activePhase && activePhase.logs.length > 0 ? activePhase.logs : workflow.logs;
  const hasLogsOrOutput = visibleLogs.length > 0 || Boolean(workflow.output);
  const joinedLogs = visibleLogs.join("\n");
  const logFileName = workflow.logPath ? workflow.logPath.split(/[\\/]/).pop() : null;
  const stateLabel = isRunning
    ? gt({ context: "workflow status" })`Running`
    : isFailed
      ? gt({ context: "workflow status" })`Failed`
      : gt({ context: "workflow status" })`Completed`;

  return (
    <div
      data-agent-workflow-card=""
      data-workflow-state={workflow.state}
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-card font-sans text-sm"
    >
      {/* Header: single animated spinner max per card */}
      <div className="flex min-w-0 items-center gap-2 border-b border-border/80 bg-muted/30 px-3 py-2">
        <span
          className={cn(
            "flex size-4 shrink-0 items-center justify-center",
            isRunning && "text-primary",
          )}
        >
          {isRunning ? (
            <Spinner size="sm" aria-hidden />
          ) : isFailed ? (
            <XIcon aria-hidden className="size-3.5 text-destructive" />
          ) : (
            <WorkflowIcon aria-hidden className="size-3.5 text-success-foreground" />
          )}
        </span>
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate font-medium text-foreground" />}
          label={workflow.description}
        >
          {workflow.description}
        </SharedTooltipTrigger>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-xs tabular-nums text-muted-foreground">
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
          "grid min-w-0",
          hasPhases ? "grid-cols-1 sm:grid-cols-[180px_minmax(0,1fr)]" : "grid-cols-1",
        )}
      >
        {hasPhases ? (
          <div
            role="tablist"
            aria-label={gt`Workflow phases`}
            aria-orientation="vertical"
            className="flex flex-col gap-0.5 border-b border-border/70 bg-muted/20 p-2 sm:border-b-0 sm:border-r"
            onKeyDown={(event) => {
              if (
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                event.nativeEvent.isComposing
              ) {
                return;
              }
              const buttons =
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              const current = Array.from(buttons).findIndex((button) => button === event.target);
              if (current < 0) return;
              const count = workflow.phases.length;
              const next =
                event.key === "ArrowDown"
                  ? (current + 1) % count
                  : event.key === "ArrowUp"
                    ? (current + count - 1) % count
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? count - 1
                        : -1;
              if (next < 0) return;
              event.preventDefault();
              const nextPhase = workflow.phases[next];
              if (nextPhase) setPinnedPhaseName(nextPhase.name);
              buttons[next]?.focus();
            }}
          >
            {workflow.phases.map((phase, index) => (
              <PhaseSidebarTab
                key={phase.name}
                id={`${idPrefix}-phase-tab-${index}`}
                controlsId={panelId}
                phase={phase}
                selected={activePhase?.name === phase.name}
                onSelect={setPinnedPhaseName}
              />
            ))}
          </div>
        ) : null}

        <div
          role={hasPhases ? "tabpanel" : undefined}
          id={hasPhases ? panelId : undefined}
          aria-labelledby={
            hasPhases && activePhaseIndex >= 0
              ? `${idPrefix}-phase-tab-${activePhaseIndex}`
              : undefined
          }
          className="flex min-w-0 flex-col gap-2 p-3"
        >
          {activePhase ? (
            <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium text-foreground">{activePhase.name}</span>
              {logFileName ? (
                <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                  {logFileName}
                </span>
              ) : null}
            </div>
          ) : null}

          {visibleAgents.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {visibleAgents.map((agent) => (
                <InspectorAgentRow key={agent.id} agent={agent} />
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {activePhase?.status === "pending" ? (
                isRunning ? (
                  activePhase === workflow.phases[0] ? (
                    <T>Starting phase…</T>
                  ) : (
                    <T>Waiting for previous phases to finish.</T>
                  )
                ) : (
                  <T>Not reached.</T>
                )
              ) : isRunning ? (
                activePhase ? (
                  <T>
                    Running phase &ldquo;<Var>{activePhase.name}</Var>&rdquo;…
                  </T>
                ) : (
                  <T>Starting workflow…</T>
                )
              ) : (
                <T>No agents recorded in this phase.</T>
              )}
            </p>
          )}

          {hasLogsOrOutput ? (
            <div className="border-t border-border/60 pt-1.5">
              <button
                type="button"
                aria-expanded={logsOpen}
                onClick={() => setLogsOpen((open) => !open)}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ScrollTextIcon aria-hidden className="size-3 shrink-0" />
                <span>
                  {visibleLogs.length > 0 ? (
                    logsOpen ? (
                      <T>
                        Hide raw log (
                        <Plural
                          n={visibleLogs.length}
                          one={
                            <>
                              <Var>{visibleLogs.length}</Var> line
                            </>
                          }
                        >
                          <Var>{visibleLogs.length}</Var> lines
                        </Plural>
                        )
                      </T>
                    ) : (
                      <T>
                        Show raw log (
                        <Plural
                          n={visibleLogs.length}
                          one={
                            <>
                              <Var>{visibleLogs.length}</Var> line
                            </>
                          }
                        >
                          <Var>{visibleLogs.length}</Var> lines
                        </Plural>
                        )
                      </T>
                    )
                  ) : logsOpen ? (
                    <T>Hide raw log</T>
                  ) : (
                    <T>Show raw log</T>
                  )}
                </span>
                <ChevronRightIcon
                  aria-hidden
                  className={cn(
                    "ml-auto size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
                    logsOpen && "rotate-90",
                  )}
                />
              </button>
              {logsOpen ? (
                <div className="mt-1.5 max-h-64 overflow-auto rounded-md border border-border bg-code p-2 font-mono text-xs text-muted-foreground">
                  {visibleLogs.length > 0 ? (
                    <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{joinedLogs}</pre>
                  ) : null}
                  {workflow.output ? (
                    <div
                      className={cn(visibleLogs.length > 0 && "mt-2 border-t border-border pt-2")}
                    >
                      <div className="mb-1 text-3xs uppercase tracking-wider text-muted-foreground/70">
                        <T>Output</T>
                      </div>
                      <pre
                        className={cn(
                          "whitespace-pre-wrap [overflow-wrap:anywhere]",
                          isFailed ? "text-destructive" : "text-foreground",
                        )}
                      >
                        {workflow.output}
                      </pre>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
