import type {
  AgentWorkflowAgent,
  AgentWorkflowAgentState,
  AgentWorkflowPhase,
  AgentWorkflowPhaseStatus,
  AgentWorkflowRunState,
  AgentWorkflowSnapshot,
} from "@harpia/shared/agentWorkflow";
import { formatDuration } from "@harpia/shared/orchestrationTimingCopy";
import { themeColorWithAlpha } from "@harpia/shared/mobileTheme";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";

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

const PHASE_STATUS_ICONS: Record<AgentWorkflowPhaseStatus, string> = {
  pending: "circle.dashed",
  running: "circle.inset.filled",
  done: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
};

const AGENT_STATUS_ICONS: Record<AgentWorkflowAgentState, string> = {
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

function phaseStatusColor(theme: Theme, status: AgentWorkflowPhaseStatus): string {
  switch (status) {
    case "running":
      return theme.primaryText;
    case "done":
      return theme.done;
    case "failed":
      return theme.danger;
    case "pending":
      return theme.iconMuted;
  }
}

function agentStatusColor(theme: Theme, state: AgentWorkflowAgentState): string {
  switch (state) {
    case "working":
      return theme.primaryText;
    case "done":
      return theme.done;
    case "failed":
      return theme.danger;
    case "cancelled":
      return theme.muted;
  }
}

function runStateBadgeColors(
  theme: Theme,
  state: AgentWorkflowRunState,
): { readonly background: string; readonly color: string } {
  switch (state) {
    case "running":
      return { background: themeColorWithAlpha(theme.primary, 0.15), color: theme.primaryText };
    case "completed":
      return { background: themeColorWithAlpha(theme.done, 0.15), color: theme.done };
    case "failed":
      return { background: theme.dangerBackground, color: theme.danger };
  }
}

function WorkflowAgentRow(props: {
  readonly agent: AgentWorkflowAgent;
  readonly theme: Theme;
  readonly m: MessageResolver;
}) {
  const { agent, theme, m } = props;
  const statusColor = agentStatusColor(theme, agent.state);
  return (
    <View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      <View
        layout={{
          gap: 4,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name={AGENT_STATUS_ICONS[agent.state]} size={13} color={statusColor} />
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            ellipsizeMode="tail"
            layout={{ flex: 1 }}
            iosRenderer="label"
          >
            {agent.role}
          </Text>
          <View
            layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
            style={{ background: theme.subtle, cornerRadius: 4 }}
          >
            <Text
              font={monoFont}
              fontSize={10}
              color={theme.muted}
              numberOfLines={1}
              iosRenderer="label"
            >
              {agent.agentType}
            </Text>
          </View>
          <Text fontSize={11} fontWeight="medium" color={statusColor} iosRenderer="label">
            {m(AGENT_STATE_LABELS[agent.state])}
          </Text>
        </View>
        {agent.result ? (
          <Text
            fontSize={12}
            color={theme.secondary}
            numberOfLines={2}
            ellipsizeMode="tail"
            layout={{ paddingLeft: 21 }}
          >
            {agent.result}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function AgentWorkflowCard(props: { readonly workflow: AgentWorkflowSnapshot }) {
  const { workflow } = props;
  const theme = useTheme();
  const m = useMessages();
  const [selectedPhaseName, setSelectedPhaseName] = useState<string | null>(null);
  const [logsExpanded, setLogsExpanded] = useState(false);

  const isRunning = workflow.state === "running";
  const nowMs = useSecondClock(isRunning && workflow.startedAt !== undefined);
  const durationLabel = resolveWorkflowDuration(workflow, nowMs, m);
  const badgeColors = runStateBadgeColors(theme, workflow.state);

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

  const logSectionLabel =
    hasLogs && hasOutput ? m(msg("Logs & output")) : hasOutput ? m(msg("Output")) : m(msg("Logs"));

  return (
    <View
      layout={{ marginBottom: 8, borderWidth: 1, overflow: "hidden" }}
      style={{
        background: theme.card,
        borderColor: theme.border,
        cornerRadius: 12,
      }}
    >
      {/* Header */}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <Icon name="point.3.connected.trianglepath.dotted" size={15} color={theme.icon} />
        <Text
          fontSize={12}
          fontWeight="semibold"
          color={theme.foreground}
          numberOfLines={2}
          ellipsizeMode="tail"
          layout={{ flex: 1 }}
        >
          {workflow.description}
        </Text>
        {durationLabel ? (
          <Text fontSize={11} color={theme.muted} iosRenderer="label">
            {durationLabel}
          </Text>
        ) : null}
        <View
          layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
          style={{ background: badgeColors.background, cornerRadius: 999 }}
        >
          <Text fontSize={11} fontWeight="medium" color={badgeColors.color} iosRenderer="label">
            {m(RUN_STATE_LABELS[workflow.state])}
          </Text>
        </View>
      </View>

      {/* Horizontal phase selector pills */}
      {workflow.phases.length > 0 ? (
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          showsHorizontalScrollIndicator={false}
          layout={{ flex: undefined, flexDirection: "row", height: 36 }}
        >
          <ScrollViewContent
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: 12,
              paddingRight: 12,
              paddingBottom: 8,
            }}
          >
            {workflow.phases.map((phase) => {
              const isSelected = activePhase?.name === phase.name;
              const doneCount = phase.agents.filter((agent) => agent.state === "done").length;
              const totalCount = phase.agents.length;
              return (
                <Pressable
                  key={phase.name}
                  onPress={() => setSelectedPhaseName(phase.name)}
                  layout={{
                    height: 26,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingLeft: 10,
                    paddingRight: 10,
                    borderWidth: 1,
                  }}
                  style={{
                    background: isSelected ? theme.primary : theme.subtle,
                    borderColor: isSelected ? theme.primary : theme.borderSubtle,
                    cornerRadius: 13,
                  }}
                >
                  <Icon
                    name={PHASE_STATUS_ICONS[phase.status]}
                    size={11}
                    color={
                      isSelected ? theme.primaryForeground : phaseStatusColor(theme, phase.status)
                    }
                  />
                  <Text
                    fontSize={11}
                    fontWeight="medium"
                    color={isSelected ? theme.primaryForeground : theme.secondary}
                    numberOfLines={1}
                    iosRenderer="label"
                  >
                    {totalCount > 0 ? `${phase.name} ${doneCount}/${totalCount}` : phase.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      ) : null}

      {/* Agent rows for active phase */}
      {visibleAgents.length > 0 ? (
        <View>
          {visibleAgents.map((agent) => (
            <WorkflowAgentRow key={agent.id} agent={agent} theme={theme} m={m} />
          ))}
        </View>
      ) : activePhase !== undefined ? (
        <View>
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          <Text
            fontSize={12}
            color={theme.muted}
            layout={{
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 8,
              paddingBottom: 8,
            }}
          >
            {isRunning && (activePhase.status === "pending" || activePhase.status === "running")
              ? m(msg("Waiting for agents…"))
              : !isRunning && activePhase.status === "pending"
                ? m(msg("Not reached."))
                : m(msg("No agents in this phase"))}
          </Text>
        </View>
      ) : isRunning ? (
        <View>
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          <Text
            fontSize={12}
            color={theme.muted}
            layout={{
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 8,
              paddingBottom: 8,
            }}
          >
            {m(msg("Starting workflow…"))}
          </Text>
        </View>
      ) : null}

      {/* Collapsible raw logs / output */}
      {hasLogSection ? (
        <View>
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          <Pressable
            onPress={() => setLogsExpanded((prev) => !prev)}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 8,
              paddingBottom: 8,
            }}
          >
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="terminal" size={12} color={theme.iconMuted} />
              <Text fontSize={11} fontWeight="medium" color={theme.secondary} iosRenderer="label">
                {hasLogs ? `${logSectionLabel} (${visibleLogs.length})` : logSectionLabel}
              </Text>
            </View>
            <Icon
              name={logsExpanded ? "chevron.up" : "chevron.down"}
              size={11}
              color={theme.chevron}
            />
          </Pressable>

          {logsExpanded ? (
            <View>
              <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
              <ScrollView
                contentInsetAdjustmentBehavior="never"
                isNestedScrollingEnabled
                layout={{ flex: undefined, maxHeight: 200 }}
                style={{ background: theme.codeBackground }}
              >
                <ScrollViewContent
                  layout={{
                    gap: 8,
                    paddingLeft: 12,
                    paddingRight: 12,
                    paddingTop: 8,
                    paddingBottom: 8,
                  }}
                >
                  {hasLogs ? (
                    <Text
                      font={monoFont}
                      fontSize={11}
                      lineHeight={16}
                      color={theme.secondary}
                      numberOfLines={0}
                    >
                      {visibleLogs.join("\n")}
                    </Text>
                  ) : null}
                  {hasOutput ? (
                    <Text
                      font={monoFont}
                      fontSize={11}
                      lineHeight={16}
                      color={theme.foreground}
                      numberOfLines={0}
                    >
                      {workflow.output?.trim()}
                    </Text>
                  ) : null}
                </ScrollViewContent>
              </ScrollView>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
