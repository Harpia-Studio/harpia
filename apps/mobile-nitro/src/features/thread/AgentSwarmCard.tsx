import type {
  AgentSwarmMessage,
  AgentSwarmScreenshot,
  AgentSwarmSnapshot,
  AgentSwarmThreadGroup,
  AgentSwarmWorker,
  AgentSwarmWorkerState,
} from "@harpia/shared/agentSwarm";
import { themeColorWithAlpha } from "@harpia/shared/mobileTheme";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";

type SwarmTabId = "overview" | "roster" | "board" | "screenshots";

const RUN_STATE_LABELS = {
  running: msg({ context: "swarm status" })`Running`,
  completed: msg({ context: "swarm status" })`Completed`,
  failed: msg({ context: "swarm status" })`Failed`,
} as const satisfies Record<AgentSwarmSnapshot["state"], string | Msg>;

const WORKER_STATE_LABELS = {
  working: msg({ context: "swarm worker status" })`Working`,
  waiting: msg({ context: "swarm worker status" })`Waiting`,
  stopped: msg({ context: "swarm worker status" })`Stopped`,
  killed: msg({ context: "swarm worker status" })`Killed`,
} as const satisfies Record<AgentSwarmWorkerState, string | Msg>;

const TAB_LABELS = {
  overview: msg({ context: "swarm tab" })`Overview`,
  roster: msg({ context: "swarm tab" })`Roster`,
  board: msg({ context: "swarm tab" })`Board`,
  screenshots: msg({ context: "swarm tab" })`Screenshots`,
} as const satisfies Record<SwarmTabId, string | Msg>;

const TAB_ICONS: Record<SwarmTabId, string> = {
  overview: "square.grid.2x2",
  roster: "person.2",
  board: "bubble.left.and.bubble.right",
  screenshots: "photo",
};

const WORKER_STATUS_ICONS: Record<AgentSwarmWorkerState, string> = {
  working: "circle.inset.filled",
  waiting: "clock",
  stopped: "pause",
  killed: "xmark.circle.fill",
};

function runStateBadgeColors(
  theme: Theme,
  state: AgentSwarmSnapshot["state"],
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

function workerStatusColor(theme: Theme, state: AgentSwarmWorkerState): string {
  switch (state) {
    case "working":
      return theme.primaryText;
    case "waiting":
      return theme.warning;
    case "stopped":
      return theme.muted;
    case "killed":
      return theme.danger;
  }
}

function buildKeyedItems<T>(
  items: ReadonlyArray<T>,
  baseKey: (item: T) => string,
): Array<{ readonly key: string; readonly item: T }> {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return { key: seen === 0 ? base : `${base}#${seen}`, item };
  });
}

function resolveActiveTab(swarm: AgentSwarmSnapshot, selectedTab: SwarmTabId | null): SwarmTabId {
  if (selectedTab !== null) {
    if (selectedTab !== "screenshots" || swarm.screenshots.length > 0) {
      return selectedTab;
    }
  }
  if (swarm.threads.length > 0 || Object.keys(swarm.tasks).length > 0 || swarm.goal !== undefined) {
    return "overview";
  }
  if (swarm.workers.length > 0) return "roster";
  if (swarm.messages.length > 0) return "board";
  return "overview";
}

function SwarmTaskLine(props: {
  readonly taskKey: string;
  readonly detail: string | undefined;
  readonly theme: Theme;
}) {
  const { taskKey, detail, theme } = props;
  return (
    <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
      <View
        layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
        style={{ background: theme.subtle, cornerRadius: 4 }}
      >
        <Text
          font={monoFont}
          fontSize={10}
          color={theme.secondary}
          numberOfLines={1}
          iosRenderer="label"
        >
          {taskKey}
        </Text>
      </View>
      {detail ? (
        <Text
          fontSize={11}
          lineHeight={16}
          color={theme.muted}
          numberOfLines={2}
          ellipsizeMode="tail"
          layout={{ flex: 1 }}
        >
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

function SwarmGroupRow(props: {
  readonly group: AgentSwarmThreadGroup;
  readonly tasks: Record<string, string>;
  readonly theme: Theme;
}) {
  const { group, tasks, theme } = props;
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
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
          iosRenderer="label"
        >
          {group.title}
        </Text>
        {group.goal ? (
          <Text fontSize={12} color={theme.secondary} numberOfLines={2} ellipsizeMode="tail">
            {group.goal}
          </Text>
        ) : null}
        {group.tasks.length > 0 ? (
          <View layout={{ gap: 4, marginTop: 2 }}>
            {group.tasks.map((taskKey) => (
              <SwarmTaskLine
                key={taskKey}
                taskKey={taskKey}
                detail={Object.hasOwn(tasks, taskKey) ? tasks[taskKey] : undefined}
                theme={theme}
              />
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function SwarmWorkerRow(props: {
  readonly worker: AgentSwarmWorker;
  readonly theme: Theme;
  readonly m: MessageResolver;
}) {
  const { worker, theme, m } = props;
  const statusColor = workerStatusColor(theme, worker.state);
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
          <Icon name={WORKER_STATUS_ICONS[worker.state]} size={13} color={statusColor} />
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            ellipsizeMode="tail"
            layout={{ flex: 1 }}
            iosRenderer="label"
          >
            {worker.name}
          </Text>
          {worker.model ? (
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
                {worker.model}
              </Text>
            </View>
          ) : null}
          <Text fontSize={11} fontWeight="medium" color={statusColor} iosRenderer="label">
            {m(WORKER_STATE_LABELS[worker.state])}
          </Text>
        </View>
        {worker.task ? (
          <Text
            fontSize={12}
            color={theme.secondary}
            numberOfLines={2}
            ellipsizeMode="tail"
            layout={{ paddingLeft: 21 }}
          >
            {worker.task}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function SwarmMessageRow(props: { readonly message: AgentSwarmMessage; readonly theme: Theme }) {
  const { message, theme } = props;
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
        {message.sender || message.channel || message.timestamp ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {message.sender ? (
              <Text
                fontSize={11}
                fontWeight="semibold"
                color={theme.foreground}
                numberOfLines={1}
                iosRenderer="label"
              >
                {message.sender}
              </Text>
            ) : null}
            {message.channel ? (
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
                  {`#${message.channel}`}
                </Text>
              </View>
            ) : null}
            {message.timestamp ? (
              <Text
                fontSize={10}
                color={theme.muted}
                numberOfLines={1}
                layout={{ marginLeft: "auto" }}
                iosRenderer="label"
              >
                {message.timestamp}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Text fontSize={12} lineHeight={17} color={theme.secondary} numberOfLines={0}>
          {message.body}
        </Text>
      </View>
    </View>
  );
}

function SwarmScreenshotRow(props: {
  readonly screenshot: AgentSwarmScreenshot;
  readonly theme: Theme;
}) {
  const { screenshot, theme } = props;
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
          <Icon name="photo" size={13} color={theme.iconMuted} />
          <Text
            fontSize={12}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={2}
            ellipsizeMode="tail"
            layout={{ flex: 1 }}
          >
            {screenshot.caption}
          </Text>
          {screenshot.workerName ? (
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
                {screenshot.workerName}
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          font={monoFont}
          fontSize={10}
          color={theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ paddingLeft: 21 }}
          iosRenderer="label"
        >
          {screenshot.path}
        </Text>
      </View>
    </View>
  );
}

export function AgentSwarmCard(props: { readonly swarm: AgentSwarmSnapshot }) {
  const { swarm } = props;
  const theme = useTheme();
  const m = useMessages();
  const [selectedTab, setSelectedTab] = useState<SwarmTabId | null>(null);

  const activeTab = resolveActiveTab(swarm, selectedTab);
  const badgeColors = runStateBadgeColors(theme, swarm.state);
  const activeWorkerCount = swarm.workers.filter((worker) => worker.state === "working").length;
  const totalWorkerCount = swarm.workers.length;

  const groupedTaskKeys = new Set(swarm.threads.flatMap((group) => group.tasks));
  const ungroupedTasks = Object.entries(swarm.tasks).filter(([key]) => !groupedTaskKeys.has(key));
  const keyedMessages = buildKeyedItems(
    swarm.messages,
    (message) =>
      `${message.timestamp ?? ""}:${message.sender ?? ""}:${message.channel ?? ""}:${message.body}`,
  );
  const keyedScreenshots = buildKeyedItems(
    swarm.screenshots,
    (screenshot) => `${screenshot.path}:${screenshot.caption}:${screenshot.workerName ?? ""}`,
  );

  const tabs: Array<{ readonly id: SwarmTabId; readonly count?: number }> = [
    {
      id: "overview",
      ...(swarm.threads.length > 0 ? { count: swarm.threads.length } : {}),
    },
    {
      id: "roster",
      ...(totalWorkerCount > 0 ? { count: totalWorkerCount } : {}),
    },
    {
      id: "board",
      ...(swarm.messages.length > 0 ? { count: swarm.messages.length } : {}),
    },
    ...(swarm.screenshots.length > 0
      ? [{ id: "screenshots" as const, count: swarm.screenshots.length }]
      : []),
  ];

  const showGoalTitle = Boolean(swarm.goal && swarm.goal.title !== swarm.title);
  const goalLine = swarm.goal?.line;
  const hasGoalSection = showGoalTitle || Boolean(goalLine);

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
        <Icon name="person.2" size={15} color={theme.icon} />
        <Text
          fontSize={12}
          fontWeight="semibold"
          color={theme.foreground}
          numberOfLines={2}
          ellipsizeMode="tail"
          layout={{ flex: 1 }}
        >
          {swarm.title}
        </Text>
        {totalWorkerCount > 0 ? (
          <Text fontSize={11} color={theme.muted} iosRenderer="label">
            {`${activeWorkerCount}/${totalWorkerCount}`}
          </Text>
        ) : null}
        <View
          layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2 }}
          style={{ background: badgeColors.background, cornerRadius: 999 }}
        >
          <Text fontSize={11} fontWeight="medium" color={badgeColors.color} iosRenderer="label">
            {m(RUN_STATE_LABELS[swarm.state])}
          </Text>
        </View>
      </View>

      {/* Goal line */}
      {hasGoalSection ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 6,
            paddingLeft: 12,
            paddingRight: 12,
            paddingBottom: 8,
          }}
        >
          <View layout={{ paddingTop: 2 }}>
            <Icon name="target" size={12} color={theme.iconMuted} />
          </View>
          <View layout={{ flex: 1, gap: 2 }}>
            {showGoalTitle && swarm.goal ? (
              <Text
                fontSize={12}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                ellipsizeMode="tail"
                iosRenderer="label"
              >
                {swarm.goal.title}
              </Text>
            ) : null}
            {goalLine ? (
              <Text
                fontSize={12}
                lineHeight={16}
                color={theme.secondary}
                numberOfLines={2}
                ellipsizeMode="tail"
              >
                {goalLine}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Horizontal tab pills */}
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
          {tabs.map((tab) => {
            const isSelected = activeTab === tab.id;
            const label = m(TAB_LABELS[tab.id]);
            return (
              <Pressable
                key={tab.id}
                onPress={() => setSelectedTab(tab.id)}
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
                  name={TAB_ICONS[tab.id]}
                  size={11}
                  color={isSelected ? theme.primaryForeground : theme.iconMuted}
                />
                <Text
                  fontSize={11}
                  fontWeight="medium"
                  color={isSelected ? theme.primaryForeground : theme.secondary}
                  numberOfLines={1}
                  iosRenderer="label"
                >
                  {tab.count !== undefined ? `${label} ${tab.count}` : label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollViewContent>
      </ScrollView>

      {/* Active tab body */}
      {activeTab === "overview" ? (
        swarm.threads.length > 0 || ungroupedTasks.length > 0 ? (
          <View>
            {swarm.threads.map((group) => (
              <SwarmGroupRow key={group.id} group={group} tasks={swarm.tasks} theme={theme} />
            ))}
            {ungroupedTasks.length > 0 ? (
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
                  {ungroupedTasks.map(([taskKey, detail]) => (
                    <SwarmTaskLine key={taskKey} taskKey={taskKey} detail={detail} theme={theme} />
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        ) : (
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
              {m(msg("No work groups yet"))}
            </Text>
          </View>
        )
      ) : null}

      {activeTab === "roster" ? (
        swarm.workers.length > 0 ? (
          <View>
            {swarm.workers.map((worker) => (
              <SwarmWorkerRow key={worker.name} worker={worker} theme={theme} m={m} />
            ))}
          </View>
        ) : (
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
              {m(msg("No workers yet"))}
            </Text>
          </View>
        )
      ) : null}

      {activeTab === "board" ? (
        keyedMessages.length > 0 ? (
          <ScrollView
            contentInsetAdjustmentBehavior="never"
            isNestedScrollingEnabled
            layout={{ flex: undefined, maxHeight: 240 }}
          >
            <ScrollViewContent>
              {keyedMessages.map(({ key, item }) => (
                <SwarmMessageRow key={key} message={item} theme={theme} />
              ))}
            </ScrollViewContent>
          </ScrollView>
        ) : (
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
              {m(msg("No board messages yet"))}
            </Text>
          </View>
        )
      ) : null}

      {activeTab === "screenshots" && keyedScreenshots.length > 0 ? (
        <View>
          {keyedScreenshots.map(({ key, item }) => (
            <SwarmScreenshotRow key={key} screenshot={item} theme={theme} />
          ))}
        </View>
      ) : null}
    </View>
  );
}
