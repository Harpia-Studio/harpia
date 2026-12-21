import type {
  AgentWorkflowAgent,
  AgentWorkflowAgentState,
  AgentWorkflowPhase,
  AgentWorkflowPhaseStatus,
  AgentWorkflowRunState,
  AgentWorkflowSnapshot,
} from "@harpia/shared/agentWorkflow";
import { formatDuration } from "@harpia/shared/orchestrationTimingCopy";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import type { MessageResolver } from "../../i18n/messages";
import { useVisibleSecondClock } from "./use-visible-second-clock";

const RUN_STATE_LABELS = {
  running: msg({ context: "workflow status" })`Running`,
  completed: msg({ context: "workflow status" })`Completed`,
  failed: msg({ context: "workflow status" })`Failed`,
} as const satisfies Record<AgentWorkflowRunState, string | Msg>;

const AGENT_STATE_LABELS = {
  working: msg({ context: "workflow agent status" })`Working`,
  done: msg({ context: "workflow agent status" })`Done`,
  failed: msg({ context: "workflow agent status" })`Failed`,
  cancelled: msg({ context: "workflow agent status" })`Cancelled`,
} as const satisfies Record<AgentWorkflowAgentState, string | Msg>;

const PHASE_STATUS_ICONS: Record<AgentWorkflowPhaseStatus, AppSymbolName> = {
  pending: "circle.dashed",
  running: "circle.inset.filled",
  done: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
};

const AGENT_STATUS_ICONS: Record<AgentWorkflowAgentState, AppSymbolName> = {
  working: "circle.inset.filled",
  done: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
  cancelled: "circle",
};

function resolveActivePhase(
  workflow: AgentWorkflowSnapshot,
  selectedPhaseName: string | null,
): AgentWorkflowPhase | undefined {
  if (workflow.phases.length === 0) return undefined;
  if (selectedPhaseName !== null) {
    const manual = workflow.phases.find((phase) => phase.name === selectedPhaseName);
    if (manual) return manual;
  }
  if (workflow.currentPhase) {
    const current = workflow.phases.find((phase) => phase.name === workflow.currentPhase);
    if (current) return current;
  }
  const running = workflow.phases.find((phase) => phase.status === "running");
  if (running) return running;
  for (let i = workflow.phases.length - 1; i >= 0; i--) {
    const phase = workflow.phases[i];
    if (phase && phase.status !== "pending") return phase;
  }
  return workflow.phases[0];
}

function resolveWorkflowDuration(
  workflow: AgentWorkflowSnapshot,
  nowMs: number,
  resolve: MessageResolver,
): string | null {
  if (
    workflow.state !== "running" &&
    typeof workflow.durationSeconds === "number" &&
    Number.isFinite(workflow.durationSeconds)
  ) {
    return formatDuration(Math.max(0, Math.round(workflow.durationSeconds * 1000)), resolve);
  }
  if (workflow.startedAt === undefined) return null;
  const endMs = workflow.state === "running" ? nowMs : workflow.settledAt;
  if (endMs === undefined) return null;
  const elapsedMs = endMs - workflow.startedAt;
  return Number.isFinite(elapsedMs) ? formatDuration(Math.max(0, elapsedMs), resolve) : null;
}

function phaseIconTintClass(status: AgentWorkflowPhaseStatus, selected: boolean): string {
  if (selected) return "accent-primary-foreground";
  switch (status) {
    case "running":
      return "accent-primary-text";
    case "done":
      return "accent-adaptive-emerald-600-400";
    case "failed":
      return "accent-danger-foreground";
    case "pending":
      return "accent-foreground-muted";
  }
}

function agentIconTintClass(state: AgentWorkflowAgentState): string {
  switch (state) {
    case "working":
      return "accent-primary-text";
    case "done":
      return "accent-adaptive-emerald-600-400";
    case "failed":
      return "accent-danger-foreground";
    case "cancelled":
      return "accent-foreground-muted";
  }
}

function agentStatusTextClass(state: AgentWorkflowAgentState): string {
  switch (state) {
    case "working":
      return "text-primary-text";
    case "done":
      return "text-adaptive-emerald-600-400";
    case "failed":
      return "text-danger-foreground";
    case "cancelled":
      return "text-foreground-muted";
  }
}

function runStateBadgeClasses(state: AgentWorkflowRunState): {
  readonly container: string;
  readonly text: string;
} {
  switch (state) {
    case "running":
      return {
        container: "bg-inline-skill-background",
        text: "text-inline-skill-foreground",
      };
    case "completed":
      return {
        container: "bg-subtle",
        text: "text-adaptive-emerald-600-400",
      };
    case "failed":
      return {
        container: "bg-danger",
        text: "text-danger-foreground",
      };
  }
}

function WorkflowAgentRow(props: {
  readonly agent: AgentWorkflowAgent;
  readonly messages: MessageResolver;
}) {
  const { agent, messages } = props;
  return (
    <View className="gap-1 border-t border-border-subtle px-3 py-2">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name={AGENT_STATUS_ICONS[agent.state]}
          size={13}
          tintColorClassName={agentIconTintClass(agent.state)}
        />
        <Text
          numberOfLines={1}
          className="min-w-0 flex-1 font-harpia-medium text-xs text-foreground"
        >
          {agent.role}
        </Text>
        <View className="rounded bg-subtle px-1.5 py-0.5">
          <Text numberOfLines={1} className="font-mono text-2xs text-foreground-muted">
            {agent.agentType}
          </Text>
        </View>
        <Text className={`text-2xs font-harpia-medium ${agentStatusTextClass(agent.state)}`}>
          {messages(AGENT_STATE_LABELS[agent.state])}
        </Text>
      </View>
      {agent.result ? (
        <Text numberOfLines={2} className="pl-5 text-xs text-foreground-secondary">
          {agent.result}
        </Text>
      ) : null}
    </View>
  );
}

export function AgentWorkflowCard(props: { readonly workflow: AgentWorkflowSnapshot }) {
  const { workflow } = props;
  const gt = useGT();
  const messages = useMessages();
  const [selectedPhaseName, setSelectedPhaseName] = useState<string | null>(null);
  const [logsExpanded, setLogsExpanded] = useState(false);

  const isRunning = workflow.state === "running";
  const nowMs = useVisibleSecondClock(isRunning && workflow.startedAt !== undefined);
  const durationLabel = resolveWorkflowDuration(workflow, nowMs, messages);
  const badgeClasses = runStateBadgeClasses(workflow.state);

  const activePhase = resolveActivePhase(workflow, selectedPhaseName);
  const visibleAgents =
    activePhase !== undefined
      ? activePhase.agents
      : workflow.phases.length === 0
        ? workflow.agents
        : [];
  const visibleLogs =
    activePhase !== undefined && activePhase.logs.length > 0 ? activePhase.logs : workflow.logs;
  const hasLogs = visibleLogs.length > 0;
  const hasOutput = Boolean(workflow.output?.trim());
  const hasLogSection = hasLogs || hasOutput;

  return (
    <View
      accessibilityLabel={gt`Workflow: ${{ description: workflow.description }}`}
      className="mb-2 overflow-hidden rounded-xl border border-border bg-card"
    >
      {/* Header */}
      <View className="flex-row items-center gap-2 px-3 py-2.5">
        <SymbolView
          name="point.3.connected.trianglepath.dotted"
          size={15}
          tintColorClassName="accent-primary-text"
        />
        <Text
          numberOfLines={2}
          className="min-w-0 flex-1 font-harpia-semibold text-xs text-foreground"
        >
          {workflow.description}
        </Text>
        {durationLabel ? (
          <Text className="text-2xs tabular-nums text-foreground-muted">{durationLabel}</Text>
        ) : null}
        <View className={`rounded-full px-2 py-0.5 ${badgeClasses.container}`}>
          <Text className={`font-harpia-medium text-2xs ${badgeClasses.text}`}>
            {messages(RUN_STATE_LABELS[workflow.state])}
          </Text>
        </View>
      </View>

      {/* Horizontal phase selector pills */}
      {workflow.phases.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="flex-row items-center gap-1.5 px-3 pb-2.5"
        >
          {workflow.phases.map((phase) => {
            const isSelected = activePhase?.name === phase.name;
            const doneCount = phase.agents.filter((agent) => agent.state === "done").length;
            const totalCount = phase.agents.length;
            return (
              <Pressable
                key={phase.name}
                accessibilityRole="tab"
                accessibilityState={{ selected: isSelected }}
                onPress={() => setSelectedPhaseName(phase.name)}
                className={`flex-row items-center gap-1.5 rounded-full border px-2.5 py-1 ${
                  isSelected
                    ? "border-primary bg-primary"
                    : "border-border-subtle bg-subtle active:opacity-80"
                }`}
              >
                <SymbolView
                  name={PHASE_STATUS_ICONS[phase.status]}
                  size={11}
                  tintColorClassName={phaseIconTintClass(phase.status, isSelected)}
                />
                <Text
                  numberOfLines={1}
                  className={`font-harpia-medium text-2xs ${
                    isSelected ? "text-primary-foreground" : "text-foreground-secondary"
                  }`}
                >
                  {phase.name}
                </Text>
                {totalCount > 0 ? (
                  <Text
                    className={`text-2xs tabular-nums ${
                      isSelected ? "text-primary-foreground/80" : "text-foreground-muted"
                    }`}
                  >
                    {`${doneCount}/${totalCount}`}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Agent rows for active phase */}
      {visibleAgents.length > 0 ? (
        <View>
          {visibleAgents.map((agent) => (
            <WorkflowAgentRow key={agent.id} agent={agent} messages={messages} />
          ))}
        </View>
      ) : activePhase !== undefined ? (
        <View className="border-t border-border-subtle px-3 py-2">
          <Text className="text-xs text-foreground-muted">
            {isRunning && (activePhase.status === "pending" || activePhase.status === "running") ? (
              <T>Waiting for agents…</T>
            ) : !isRunning && activePhase.status === "pending" ? (
              <T>Not reached.</T>
            ) : (
              <T>No agents in this phase</T>
            )}
          </Text>
        </View>
      ) : isRunning ? (
        <View className="border-t border-border-subtle px-3 py-2">
          <Text className="text-xs text-foreground-muted">
            <T>Starting workflow…</T>
          </Text>
        </View>
      ) : null}

      {/* Collapsible raw logs / output */}
      {hasLogSection ? (
        <View className="border-t border-border-subtle">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: logsExpanded }}
            onPress={() => setLogsExpanded((prev) => !prev)}
            className="flex-row items-center justify-between px-3 py-2 active:bg-subtle"
          >
            <View className="flex-row items-center gap-1.5">
              <SymbolView name="terminal" size={12} tintColorClassName="accent-icon-muted" />
              <Text className="font-harpia-medium text-2xs text-foreground-secondary">
                {hasLogs && hasOutput ? (
                  <T>Logs & output</T>
                ) : hasOutput ? (
                  <T>Output</T>
                ) : (
                  <T>Logs</T>
                )}
              </Text>
              {hasLogs ? (
                <Text className="text-2xs tabular-nums text-foreground-muted">
                  {`(${visibleLogs.length})`}
                </Text>
              ) : null}
            </View>
            <SymbolView
              name={logsExpanded ? "chevron.up" : "chevron.down"}
              size={11}
              tintColorClassName="accent-chevron"
            />
          </Pressable>

          {logsExpanded ? (
            <ScrollView
              nestedScrollEnabled
              className="max-h-56 border-t border-border-subtle bg-subtle/50 px-3 py-2"
            >
              {hasLogs ? (
                <Text selectable className="font-mono text-2xs leading-4 text-foreground-secondary">
                  {visibleLogs.join("\n")}
                </Text>
              ) : null}
              {hasOutput ? (
                <View className={hasLogs ? "mt-2 border-t border-border-subtle pt-2" : undefined}>
                  <Text selectable className="font-mono text-2xs leading-4 text-foreground">
                    {workflow.output?.trim()}
                  </Text>
                </View>
              ) : null}
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
