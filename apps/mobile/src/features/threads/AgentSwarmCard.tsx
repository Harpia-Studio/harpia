import type {
  AgentSwarmMessage,
  AgentSwarmScreenshot,
  AgentSwarmSnapshot,
  AgentSwarmThreadGroup,
  AgentSwarmWorker,
  AgentSwarmWorkerState,
} from "@harpia/shared/agentSwarm";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import type { MessageResolver } from "../../i18n/messages";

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

const TAB_ICONS: Record<SwarmTabId, AppSymbolName> = {
  overview: "square.grid.2x2",
  roster: "person.2",
  board: "bubble.left.and.bubble.right",
  screenshots: "photo",
};

const WORKER_STATUS_ICONS: Record<AgentSwarmWorkerState, AppSymbolName> = {
  working: "circle.inset.filled",
  waiting: "clock",
  stopped: "pause",
  killed: "xmark.circle.fill",
};

function runStateBadgeClasses(state: AgentSwarmSnapshot["state"]): {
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

function workerIconTintClass(state: AgentSwarmWorkerState): string {
  switch (state) {
    case "working":
      return "accent-primary-text";
    case "waiting":
      return "accent-adaptive-amber-600-400";
    case "stopped":
      return "accent-foreground-muted";
    case "killed":
      return "accent-danger-foreground";
  }
}

function workerStatusTextClass(state: AgentSwarmWorkerState): string {
  switch (state) {
    case "working":
      return "text-primary-text";
    case "waiting":
      return "text-adaptive-amber-600-400";
    case "stopped":
      return "text-foreground-muted";
    case "killed":
      return "text-danger-foreground";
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

function SwarmGroupRow(props: {
  readonly group: AgentSwarmThreadGroup;
  readonly tasks: Record<string, string>;
}) {
  const { group, tasks } = props;
  return (
    <View className="gap-1 border-t border-border-subtle px-3 py-2">
      <Text numberOfLines={1} className="font-harpia-medium text-xs text-foreground">
        {group.title}
      </Text>
      {group.goal ? (
        <Text numberOfLines={2} className="text-xs text-foreground-secondary">
          {group.goal}
        </Text>
      ) : null}
      {group.tasks.length > 0 ? (
        <View className="mt-0.5 gap-1">
          {group.tasks.map((taskKey) => {
            const detail = Object.hasOwn(tasks, taskKey) ? tasks[taskKey] : undefined;
            return (
              <View key={taskKey} className="flex-row items-start gap-1.5">
                <View className="rounded bg-subtle px-1.5 py-0.5">
                  <Text numberOfLines={1} className="font-mono text-2xs text-foreground-secondary">
                    {taskKey}
                  </Text>
                </View>
                {detail ? (
                  <Text
                    numberOfLines={2}
                    className="min-w-0 flex-1 text-2xs leading-4 text-foreground-muted"
                  >
                    {detail}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

function SwarmWorkerRow(props: {
  readonly worker: AgentSwarmWorker;
  readonly messages: MessageResolver;
}) {
  const { worker, messages } = props;
  return (
    <View className="gap-1 border-t border-border-subtle px-3 py-2">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name={WORKER_STATUS_ICONS[worker.state]}
          size={13}
          tintColorClassName={workerIconTintClass(worker.state)}
        />
        <Text
          numberOfLines={1}
          className="min-w-0 flex-1 font-harpia-medium text-xs text-foreground"
        >
          {worker.name}
        </Text>
        {worker.model ? (
          <View className="rounded bg-subtle px-1.5 py-0.5">
            <Text numberOfLines={1} className="font-mono text-2xs text-foreground-muted">
              {worker.model}
            </Text>
          </View>
        ) : null}
        <Text className={`font-harpia-medium text-2xs ${workerStatusTextClass(worker.state)}`}>
          {messages(WORKER_STATE_LABELS[worker.state])}
        </Text>
      </View>
      {worker.task ? (
        <Text numberOfLines={2} className="pl-5 text-xs text-foreground-secondary">
          {worker.task}
        </Text>
      ) : null}
    </View>
  );
}

function SwarmMessageRow(props: { readonly message: AgentSwarmMessage }) {
  const { message } = props;
  return (
    <View className="gap-1 border-t border-border-subtle px-3 py-2">
      {message.sender || message.channel || message.timestamp ? (
        <View className="flex-row items-center gap-1.5">
          {message.sender ? (
            <Text numberOfLines={1} className="font-harpia-semibold text-2xs text-foreground">
              {message.sender}
            </Text>
          ) : null}
          {message.channel ? (
            <View className="rounded bg-subtle px-1.5 py-0.5">
              <Text numberOfLines={1} className="font-mono text-2xs text-foreground-muted">
                {`#${message.channel}`}
              </Text>
            </View>
          ) : null}
          {message.timestamp ? (
            <Text numberOfLines={1} className="ml-auto text-2xs tabular-nums text-foreground-muted">
              {message.timestamp}
            </Text>
          ) : null}
        </View>
      ) : null}
      <Text selectable className="text-xs leading-4 text-foreground-secondary">
        {message.body}
      </Text>
    </View>
  );
}

function SwarmScreenshotRow(props: { readonly screenshot: AgentSwarmScreenshot }) {
  const { screenshot } = props;
  return (
    <View className="gap-1 border-t border-border-subtle px-3 py-2">
      <View className="flex-row items-center gap-2">
        <SymbolView name="photo" size={13} tintColorClassName="accent-icon-muted" />
        <Text
          numberOfLines={2}
          className="min-w-0 flex-1 font-harpia-medium text-xs text-foreground"
        >
          {screenshot.caption}
        </Text>
        {screenshot.workerName ? (
          <View className="rounded bg-subtle px-1.5 py-0.5">
            <Text numberOfLines={1} className="font-mono text-2xs text-foreground-muted">
              {screenshot.workerName}
            </Text>
          </View>
        ) : null}
      </View>
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        className="pl-5 font-mono text-2xs text-foreground-muted"
      >
        {screenshot.path}
      </Text>
    </View>
  );
}

export function AgentSwarmCard(props: { readonly swarm: AgentSwarmSnapshot }) {
  const { swarm } = props;
  const gt = useGT();
  const messages = useMessages();
  const [selectedTab, setSelectedTab] = useState<SwarmTabId | null>(null);

  const activeTab = resolveActiveTab(swarm, selectedTab);
  const badgeClasses = runStateBadgeClasses(swarm.state);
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
      accessibilityLabel={gt`Swarm: ${{ title: swarm.title }}`}
      className="mb-2 overflow-hidden rounded-xl border border-border bg-card"
    >
      {/* Header */}
      <View className="flex-row items-center gap-2 px-3 py-2.5">
        <SymbolView name="person.2" size={15} tintColorClassName="accent-icon" />
        <Text
          numberOfLines={2}
          className="min-w-0 flex-1 font-harpia-semibold text-xs text-foreground"
        >
          {swarm.title}
        </Text>
        {totalWorkerCount > 0 ? (
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {`${activeWorkerCount}/${totalWorkerCount}`}
          </Text>
        ) : null}
        <View className={`rounded-full px-2 py-0.5 ${badgeClasses.container}`}>
          <Text className={`font-harpia-medium text-2xs ${badgeClasses.text}`}>
            {messages(RUN_STATE_LABELS[swarm.state])}
          </Text>
        </View>
      </View>

      {/* Goal line */}
      {hasGoalSection ? (
        <View className="flex-row items-start gap-1.5 px-3 pb-2">
          <View className="pt-0.5">
            <SymbolView name="target" size={12} tintColorClassName="accent-icon-muted" />
          </View>
          <View className="min-w-0 flex-1 gap-0.5">
            {showGoalTitle && swarm.goal ? (
              <Text numberOfLines={1} className="font-harpia-medium text-xs text-foreground">
                {swarm.goal.title}
              </Text>
            ) : null}
            {goalLine ? (
              <Text numberOfLines={2} className="text-xs leading-4 text-foreground-secondary">
                {goalLine}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Horizontal tab pills */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="flex-row items-center gap-1.5 px-3 pb-2.5"
      >
        {tabs.map((tab) => {
          const isSelected = activeTab === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: isSelected }}
              onPress={() => setSelectedTab(tab.id)}
              className={`flex-row items-center gap-1.5 rounded-full border px-2.5 py-1 ${
                isSelected
                  ? "border-primary bg-primary"
                  : "border-border-subtle bg-subtle active:opacity-80"
              }`}
            >
              <SymbolView
                name={TAB_ICONS[tab.id]}
                size={11}
                tintColorClassName={
                  isSelected ? "accent-primary-foreground" : "accent-foreground-muted"
                }
              />
              <Text
                numberOfLines={1}
                className={`font-harpia-medium text-2xs ${
                  isSelected ? "text-primary-foreground" : "text-foreground-secondary"
                }`}
              >
                {messages(TAB_LABELS[tab.id])}
              </Text>
              {tab.count !== undefined ? (
                <Text
                  className={`text-2xs tabular-nums ${
                    isSelected ? "text-primary-foreground/80" : "text-foreground-muted"
                  }`}
                >
                  {tab.count}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Active tab body */}
      {activeTab === "overview" ? (
        swarm.threads.length > 0 || ungroupedTasks.length > 0 ? (
          <View>
            {swarm.threads.map((group) => (
              <SwarmGroupRow key={group.id} group={group} tasks={swarm.tasks} />
            ))}
            {ungroupedTasks.length > 0 ? (
              <View className="gap-1 border-t border-border-subtle px-3 py-2">
                {ungroupedTasks.map(([taskKey, detail]) => (
                  <View key={taskKey} className="flex-row items-start gap-1.5">
                    <View className="rounded bg-subtle px-1.5 py-0.5">
                      <Text
                        numberOfLines={1}
                        className="font-mono text-2xs text-foreground-secondary"
                      >
                        {taskKey}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={2}
                      className="min-w-0 flex-1 text-2xs leading-4 text-foreground-muted"
                    >
                      {detail}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : (
          <View className="border-t border-border-subtle px-3 py-2">
            <Text className="text-xs text-foreground-muted">
              <T>No work groups yet</T>
            </Text>
          </View>
        )
      ) : null}

      {activeTab === "roster" ? (
        swarm.workers.length > 0 ? (
          <View>
            {swarm.workers.map((worker) => (
              <SwarmWorkerRow key={worker.name} worker={worker} messages={messages} />
            ))}
          </View>
        ) : (
          <View className="border-t border-border-subtle px-3 py-2">
            <Text className="text-xs text-foreground-muted">
              <T>No workers yet</T>
            </Text>
          </View>
        )
      ) : null}

      {activeTab === "board" ? (
        keyedMessages.length > 0 ? (
          <ScrollView nestedScrollEnabled className="max-h-64">
            {keyedMessages.map(({ key, item }) => (
              <SwarmMessageRow key={key} message={item} />
            ))}
          </ScrollView>
        ) : (
          <View className="border-t border-border-subtle px-3 py-2">
            <Text className="text-xs text-foreground-muted">
              <T>No board messages yet</T>
            </Text>
          </View>
        )
      ) : null}

      {activeTab === "screenshots" && keyedScreenshots.length > 0 ? (
        <View>
          {keyedScreenshots.map(({ key, item }) => (
            <SwarmScreenshotRow key={key} screenshot={item} />
          ))}
        </View>
      ) : null}
    </View>
  );
}
