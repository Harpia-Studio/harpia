import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@harpia/client-runtime/state/shell";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  workingDurationShownMs,
} from "@harpia/client-runtime/state/models";
import { toServerClock } from "@harpia/client-runtime/clock";
import { settleAsyncResult } from "@harpia/client-runtime/state/runtime";
import type { EnvironmentId } from "@harpia/contracts";
import * as Haptics from "expo-haptics";
import { AsyncResult } from "effect/reactivity";
import { msg, plural, part, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Linking, Platform, Pressable, ScrollView, Text as RNText, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { runtime } from "../../lib/runtime";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { relativeTime } from "../../lib/time";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { refreshLocalNotificationsPermission } from "../agent-awareness/localThreadNotifications";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { notificationStatusAtom } from "../settings/SettingsNotificationsRouteScreen";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import type {
  HomeAttentionItem,
  HomeAttentionKind,
  HomePulse,
  HomeQuickFilter,
} from "./home-attention";

const ATTENTION_META: Readonly<
  Record<
    HomeAttentionKind,
    {
      readonly label: string | Msg;
      readonly icon: AppSymbolName;
      readonly textClassName: string;
      readonly iconTintClassName: string;
    }
  >
> = {
  approval: {
    label: msg({ context: "triage badge, waiting for approval" })`Approval`,
    icon: "exclamationmark.shield",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  input: {
    label: msg({ context: "triage badge, waiting for user input" })`Question`,
    icon: "questionmark.bubble",
    textClassName: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  request: {
    label: msg({ context: "triage badge, guest request" })`Request`,
    icon: "person.crop.circle",
    textClassName: "text-adaptive-fuchsia-600-300",
    iconTintClassName: "accent-adaptive-fuchsia-600-300",
  },
  failed: {
    label: msg({ context: "triage badge, thread failed" })`Failed`,
    icon: "exclamationmark.circle",
    textClassName: "text-danger-foreground",
    iconTintClassName: "accent-danger-foreground",
  },
  limited: {
    label: msg({ context: "triage badge, usage limit reached" })`Limited`,
    icon: "exclamationmark.circle",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  woke: {
    label: msg({ context: "triage badge, woke from snooze" })`Woke`,
    icon: "alarm",
    textClassName: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  done: {
    label: msg({ context: "triage badge, finished turn" })`Done`,
    icon: "checkmark.circle",
    textClassName: "text-adaptive-emerald-700-300",
    iconTintClassName: "accent-adaptive-emerald-700-300",
  },
  ready: {
    label: msg({ context: "triage badge, finished and already viewed" })`Ready`,
    icon: "checkmark.circle",
    textClassName: "text-foreground-muted",
    iconTintClassName: "accent-icon-muted",
  },
};

const MAX_COLLAPSED_TRIAGE_ROWS = 4;
const TABULAR_TIME_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: "600" as const,
  fontVariant: ["tabular-nums" as const],
};

function WorkingElapsedLabel(props: {
  readonly environmentId: EnvironmentId;
  readonly thread: EnvironmentThreadShell;
}) {
  const m = useMessages();
  const startedAt = resolveThreadWorkingStartedAt(props.thread);
  const startedAtMs = Date.parse(startedAt ?? "");
  const active = Number.isFinite(startedAtMs);
  const shownMs = useVisibleSecondClock(active, (nowMs) =>
    active ? workingDurationShownMs(toServerClock(props.environmentId, nowMs) - startedAtMs) : 0,
  );
  if (!active) return null;
  return (
    <RNText style={TABULAR_TIME_STYLE} className="text-xs text-adaptive-sky-600-400">
      {formatWorkingDurationLabel(shownMs, m)}
    </RNText>
  );
}

function NotificationPermissionBanner(props: { readonly hasConnectedEnvironment: boolean }) {
  const gt = useGT();
  const notificationStatus = useAtomValue(notificationStatusAtom);
  const setNotificationStatus = useAtomSet(notificationStatusAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [enabling, setEnabling] = useState(false);

  const dismissed =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.notificationPromptDismissed === true;

  if (!props.hasConnectedEnvironment || notificationStatus !== "disabled" || dismissed) {
    return null;
  }

  const handleEnable = async () => {
    if (enabling) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setEnabling(true);
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    setEnabling(false);
    if (result._tag === "Success" && result.value.type === "granted") {
      setNotificationStatus("enabled");
      await savePreferences({
        localNotificationsEnabled: true,
        backgroundMonitorEnabled: true,
      });
      await refreshLocalNotificationsPermission();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      return;
    }
    if (result._tag === "Success" && result.value.type === "denied" && !result.value.canAskAgain) {
      void Linking.openSettings();
    }
  };

  return (
    <View className="mx-4 mb-2.5 flex-row items-center gap-3 rounded-[20px] border border-border bg-card px-3.5 py-2.5">
      <View className="size-9 shrink-0 items-center justify-center rounded-full bg-subtle">
        <SymbolView name="bell.badge" size={18} tintColorClassName="accent-primary-text" />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-sm font-harpia-semibold text-foreground" numberOfLines={1}>
          {gt`Turn on agent alerts`}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {gt`Get pinged for approvals, questions, and done turns`}
        </Text>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Enable notifications`}
        disabled={enabling}
        onPress={() => void handleEnable()}
        className="min-h-10 justify-center rounded-full bg-primary px-3.5 active:opacity-75"
      >
        <Text className="text-xs font-harpia-semibold text-primary-foreground">
          {enabling ? gt`Enabling…` : gt`Enable`}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Dismiss notification banner`}
        hitSlop={6}
        onPress={() => {
          void Haptics.selectionAsync();
          void savePreferences({ notificationPromptDismissed: true });
        }}
        className="size-9 items-center justify-center rounded-full active:opacity-60"
      >
        <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
      </Pressable>
    </View>
  );
}

function FilterPill(props: {
  readonly label: string;
  readonly count?: number;
  readonly selected: boolean;
  readonly emphasize?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      hitSlop={5}
      onPress={props.onPress}
      className={cn(
        "min-h-9 flex-row items-center gap-1.5 rounded-full px-3.5 py-1.5 active:opacity-75",
        props.selected
          ? "bg-primary"
          : props.emphasize
            ? "border border-border bg-card"
            : "bg-subtle",
      )}
    >
      <Text
        className={cn(
          "text-xs font-harpia-semibold",
          props.selected ? "text-primary-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
      {props.count !== undefined && props.count > 0 ? (
        <RNText
          style={TABULAR_TIME_STYLE}
          className={cn(
            "text-xs",
            props.selected
              ? "text-primary-foreground"
              : props.emphasize
                ? "text-warning-foreground"
                : "text-foreground-muted",
          )}
        >
          {props.count}
        </RNText>
      ) : null}
    </Pressable>
  );
}

export function HomeQuickFilterBar(props: {
  readonly pulse: HomePulse;
  readonly activeFilter: HomeQuickFilter;
  readonly onFilterChange: (filter: HomeQuickFilter) => void;
  readonly activeScopeChipLabel: string | null;
  readonly onClearScopeFilter: () => void;
  readonly topInset?: number;
  readonly horizontalInset?: number;
  readonly surfaceClassName?: string;
}) {
  const gt = useGT();
  const { pulse, activeFilter } = props;
  const totalNeedsYou = pulse.attention.length;

  const handleSetFilter = (next: HomeQuickFilter) => {
    if (next === activeFilter) return;
    void Haptics.selectionAsync();
    props.onFilterChange(next);
  };

  return (
    <View
      className={cn("border-b border-border-subtle", props.surfaceClassName)}
      style={{
        paddingTop: props.topInset ?? (Platform.OS === "android" ? 12 : 6),
      }}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 16 + (props.horizontalInset ?? 0),
          paddingBottom: 10,
          gap: 8,
        }}
      >
        <FilterPill
          label={gt({ context: "home thread filter tab" })`All`}
          selected={activeFilter === "all"}
          onPress={() => handleSetFilter("all")}
        />
        <FilterPill
          label={gt`Needs you`}
          count={totalNeedsYou}
          selected={activeFilter === "needs_you"}
          emphasize={pulse.urgentCount > 0}
          onPress={() => handleSetFilter("needs_you")}
        />
        <FilterPill
          label={gt({ context: "home thread filter tab" })`Working`}
          count={pulse.workingCount}
          selected={activeFilter === "working"}
          onPress={() => handleSetFilter("working")}
        />
        <FilterPill
          label={gt({ context: "home thread filter tab" })`Done`}
          count={pulse.doneCount}
          selected={activeFilter === "done"}
          onPress={() => handleSetFilter("done")}
        />
        {props.activeScopeChipLabel ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Clear ${{ scope: props.activeScopeChipLabel }} filter`}
            hitSlop={5}
            onPress={() => {
              void Haptics.selectionAsync();
              props.onClearScopeFilter();
            }}
            className="min-h-9 flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 active:opacity-70"
          >
            <Text
              className="max-w-[140px] text-xs font-harpia-medium text-foreground"
              numberOfLines={1}
            >
              {props.activeScopeChipLabel}
            </Text>
            <SymbolView name="xmark" size={12} tintColorClassName="accent-icon-muted" />
          </Pressable>
        ) : null}
      </ScrollView>
    </View>
  );
}

export function HomeAttentionDeck(props: {
  readonly pulse: HomePulse;
  readonly activeFilter: HomeQuickFilter;
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly projectTitleByKey: ReadonlyMap<string, string>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly canOperateEnvironment: (environmentId: EnvironmentId) => boolean;
  readonly hasConnectedEnvironment: boolean;
  readonly now: string;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSettleThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly sidebarPane?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [settlingKeys, setSettlingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [settlingAll, setSettlingAll] = useState(false);
  const { pulse, activeFilter } = props;

  const totalNeedsYou = pulse.attention.length;

  const isSettleable = (item: HomeAttentionItem) =>
    (item.kind === "done" || item.kind === "woke" || item.kind === "ready") &&
    props.settlementEnvironmentIds.has(item.thread.environmentId) &&
    props.canOperateEnvironment(item.thread.environmentId);

  const settleableDoneItems = activeFilter === "done" ? pulse.done.filter(isSettleable) : [];

  const handleQuickSettle = async (item: HomeAttentionItem) => {
    if (settlingKeys.has(item.threadKey)) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setSettlingKeys((current) => new Set([...current, item.threadKey]));
    await props.onSettleThread(item.thread);
    setSettlingKeys((current) => {
      const next = new Set(current);
      next.delete(item.threadKey);
      return next;
    });
  };

  const handleSettleAllDone = () => {
    if (settlingAll || settleableDoneItems.length < 2) return;
    const targets = settleableDoneItems;
    const count = targets.length;
    void Haptics.selectionAsync();
    Dialog.alert(
      gt`Settle ${{ count }} finished threads?`,
      gt`Moves them to your Settled list. You can reopen them anytime.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Settle all`,
          onPress: () => {
            setSettlingAll(true);
            setSettlingKeys(
              (current) => new Set([...current, ...targets.map((item) => item.threadKey)]),
            );
            void props
              .onSettleThreads(targets.map((item) => item.thread))
              .then((settledCount) => {
                if (settledCount > 0) {
                  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                }
              })
              .catch(() => undefined)
              .finally(() => {
                setSettlingAll(false);
                setSettlingKeys((current) => {
                  const next = new Set(current);
                  for (const item of targets) next.delete(item.threadKey);
                  return next;
                });
              });
          },
        },
      ],
    );
  };

  const attentionItems =
    activeFilter === "done"
      ? pulse.done
      : activeFilter === "needs_you"
        ? pulse.attention
        : expanded
          ? pulse.attention
          : pulse.attention.slice(0, MAX_COLLAPSED_TRIAGE_ROWS);
  const hiddenAttentionCount =
    activeFilter === "all" && !expanded
      ? Math.max(0, pulse.attention.length - MAX_COLLAPSED_TRIAGE_ROWS)
      : 0;

  const showAttentionDeck =
    (activeFilter === "all" || activeFilter === "needs_you" || activeFilter === "done") &&
    attentionItems.length > 0;
  const showWorkingDeck = activeFilter === "working";

  return (
    <View className={props.sidebarPane ? "pt-1" : "pt-0"}>
      <NotificationPermissionBanner hasConnectedEnvironment={props.hasConnectedEnvironment} />

      {showAttentionDeck ? (
        <View className="mx-4 mb-3">
          <View className="mb-1.5 flex-row items-center justify-between px-1">
            <Text className="text-2xs font-harpia-bold uppercase tracking-[0.9px] text-foreground-muted">
              {activeFilter === "done" ? gt`Ready to review` : gt`Needs you`}
            </Text>
            <View className="flex-row items-center gap-3">
              {activeFilter === "done" && settleableDoneItems.length >= 2 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Settle all finished threads`}
                  disabled={settlingAll}
                  hitSlop={8}
                  onPress={handleSettleAllDone}
                  className={cn("active:opacity-65", settlingAll && "opacity-45")}
                >
                  <Text className="text-xs font-harpia-semibold text-primary-text">
                    {gt`Settle all`}
                  </Text>
                </Pressable>
              ) : null}
              <RNText style={TABULAR_TIME_STYLE} className="text-2xs text-foreground-muted">
                {activeFilter === "done" ? pulse.doneCount : totalNeedsYou}
              </RNText>
            </View>
          </View>
          <View className="overflow-hidden rounded-[20px] border border-border bg-card">
            {attentionItems.map((item, index) => {
              const meta = ATTENTION_META[item.kind];
              const projectKey = scopedProjectKey(item.thread.environmentId, item.thread.projectId);
              const project = props.projectByKey.get(projectKey) ?? null;
              const projectLabel =
                props.projectTitleByKey.get(projectKey) ?? project?.title ?? null;
              const canQuickSettle = isSettleable(item);
              const isSettling = settlingKeys.has(item.threadKey);
              const timeLabel = relativeTime(
                new Date(item.activityTimestampMs).toISOString(),
                Date.parse(props.now),
                m,
              );

              return (
                <View
                  key={item.threadKey}
                  className={index > 0 ? "border-t border-border-subtle" : undefined}
                >
                  <RowPressable
                    accessibilityRole="button"
                    accessibilityLabel={`${m(meta.label)}: ${item.thread.title}`}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      props.onSelectThread(item.thread);
                    }}
                    className="min-h-[64px] flex-row items-center gap-3 px-4 py-3"
                  >
                    <View className="min-w-0 flex-1 gap-1">
                      <View className="flex-row items-center gap-1.5">
                        <SymbolView
                          name={meta.icon}
                          size={13}
                          tintColorClassName={meta.iconTintClassName}
                          type="monochrome"
                          weight="semibold"
                        />
                        <Text className={cn("text-xs font-harpia-bold", meta.textClassName)}>
                          {m(meta.label)}
                        </Text>
                        {projectLabel ? (
                          <Text
                            className="min-w-0 shrink text-xs text-foreground-muted"
                            numberOfLines={1}
                          >
                            {`· ${projectLabel}`}
                          </Text>
                        ) : null}
                        {timeLabel ? (
                          <Text className="ml-auto shrink-0 text-xs text-foreground-tertiary">
                            {timeLabel}
                          </Text>
                        ) : null}
                      </View>
                      <Text
                        className="text-base font-harpia-semibold leading-[21px] text-foreground"
                        numberOfLines={2}
                      >
                        {item.thread.title}
                      </Text>
                      {item.errorSnippet ? (
                        <Text
                          className={cn(
                            "text-xs",
                            item.kind === "limited"
                              ? "text-warning-foreground"
                              : "text-danger-foreground",
                          )}
                          numberOfLines={1}
                        >
                          {item.errorSnippet}
                        </Text>
                      ) : item.previewSnippet ? (
                        <Text
                          className="text-xs leading-[17px] text-foreground-muted"
                          numberOfLines={2}
                        >
                          {item.previewSnippet}
                        </Text>
                      ) : null}
                    </View>
                    {canQuickSettle ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Settle ${{ title: item.thread.title }}`}
                        disabled={isSettling}
                        hitSlop={4}
                        onPress={(event) => {
                          event.stopPropagation();
                          void handleQuickSettle(item);
                        }}
                        className={cn(
                          "size-11 shrink-0 items-center justify-center rounded-full bg-subtle active:opacity-70",
                          isSettling && "opacity-45",
                        )}
                      >
                        <SymbolView
                          name="checkmark"
                          size={16}
                          tintColorClassName="accent-foreground"
                          weight="semibold"
                        />
                      </Pressable>
                    ) : (
                      <SymbolView
                        name="chevron.right"
                        size={14}
                        tintColorClassName="accent-icon-muted"
                      />
                    )}
                  </RowPressable>
                </View>
              );
            })}
            {hiddenAttentionCount > 0 ? (
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel={gt`${plural(
                  { count: hiddenAttentionCount },
                  {
                    one: part`Show ${{ count: hiddenAttentionCount }} more thread needing you`,
                    other: part`Show ${{ count: hiddenAttentionCount }} more threads needing you`,
                  },
                )}`}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setExpanded(true);
                }}
                className="min-h-12 flex-row items-center justify-center gap-1.5 border-t border-border-subtle px-4 py-2.5"
              >
                <Text className="text-xs font-harpia-semibold text-primary-text">
                  {gt`${plural(
                    { count: hiddenAttentionCount },
                    {
                      one: part`Show ${{ count: hiddenAttentionCount }} more`,
                      other: part`Show ${{ count: hiddenAttentionCount }} more`,
                    },
                  )}`}
                </Text>
                <SymbolView
                  name="chevron.down"
                  size={12}
                  tintColorClassName="accent-primary-text"
                />
              </RowPressable>
            ) : expanded &&
              activeFilter === "all" &&
              pulse.attention.length > MAX_COLLAPSED_TRIAGE_ROWS ? (
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel={gt`Show fewer threads needing you`}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setExpanded(false);
                }}
                className="min-h-11 flex-row items-center justify-center gap-1.5 border-t border-border-subtle px-4 py-2"
              >
                <Text className="text-xs font-harpia-medium text-foreground-muted">
                  {gt`Show less`}
                </Text>
              </RowPressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {showWorkingDeck ? (
        <View className="mx-4 mb-3">
          <View className="mb-1.5 flex-row items-center justify-between px-1">
            <Text className="text-2xs font-harpia-bold uppercase tracking-[0.9px] text-foreground-muted">
              {gt`Working now`}
            </Text>
            <RNText style={TABULAR_TIME_STYLE} className="text-2xs text-foreground-muted">
              {pulse.workingCount}
            </RNText>
          </View>
          {pulse.working.length > 0 ? (
            <View className="overflow-hidden rounded-[20px] border border-border bg-card">
              {pulse.working.map((thread, index) => {
                const projectKey = scopedProjectKey(thread.environmentId, thread.projectId);
                const project = props.projectByKey.get(projectKey) ?? null;
                const projectLabel =
                  props.projectTitleByKey.get(projectKey) ?? project?.title ?? null;
                return (
                  <View
                    key={`${thread.environmentId}:${thread.id}`}
                    className={index > 0 ? "border-t border-border-subtle" : undefined}
                  >
                    <RowPressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`${{ title: thread.title }}, Working`}
                      onPress={() => {
                        void Haptics.selectionAsync();
                        props.onSelectThread(thread);
                      }}
                      className="min-h-[60px] flex-row items-center gap-3 px-4 py-3"
                    >
                      {project ? (
                        <ProjectFavicon
                          environmentId={project.environmentId}
                          faviconPath={project.faviconPath}
                          projectIcon={project.projectIcon}
                          size={20}
                          projectTitle={project.title}
                          workspaceRoot={project.workspaceRoot}
                        />
                      ) : null}
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text
                          className="text-base font-harpia-medium leading-[21px] text-foreground"
                          numberOfLines={2}
                        >
                          {thread.title}
                        </Text>
                        <View className="flex-row items-center gap-1.5">
                          <SymbolView
                            name="circle.dashed"
                            size={12}
                            tintColorClassName="accent-adaptive-sky-600-400"
                          />
                          <WorkingElapsedLabel
                            environmentId={thread.environmentId}
                            thread={thread}
                          />
                          {projectLabel ? (
                            <Text
                              className="min-w-0 shrink text-xs text-foreground-muted"
                              numberOfLines={1}
                            >
                              {`· ${projectLabel}`}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                      <SymbolView
                        name="chevron.right"
                        size={14}
                        tintColorClassName="accent-icon-muted"
                      />
                    </RowPressable>
                  </View>
                );
              })}
            </View>
          ) : (
            <View className="rounded-[20px] border border-border-subtle bg-card px-4 py-5">
              <Text className="text-center text-sm text-foreground-muted">
                {gt`No agents are working right now.`}
              </Text>
            </View>
          )}
        </View>
      ) : null}

      {activeFilter === "needs_you" && totalNeedsYou === 0 ? (
        <View className="mx-4 mb-3 rounded-[20px] border border-border-subtle bg-card px-4 py-5">
          <Text className="text-center text-sm font-harpia-medium text-foreground">
            {gt`All caught up`}
          </Text>
          <Text className="mt-1 text-center text-xs text-foreground-muted">
            {gt`No approvals, questions, or unseen results waiting on you.`}
          </Text>
        </View>
      ) : null}

      {activeFilter === "done" && pulse.doneCount === 0 ? (
        <View className="mx-4 mb-3 rounded-[20px] border border-border-subtle bg-card px-4 py-5">
          <Text className="text-center text-sm text-foreground-muted">
            {gt`No finished threads waiting for review.`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
