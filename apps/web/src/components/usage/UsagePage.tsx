import { useAtomValue } from "@effect/atom-react";
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { settlePromise } from "@harpia/client-runtime/state/runtime";
import { environmentIdsKey, refreshUsageLimits } from "@harpia/client-runtime/state/usage";
import type { EnvironmentId } from "@harpia/contracts";
import {
  enumerateDays,
  enumerateHourStarts,
  formatDateTimeShort,
  formatDayShort,
  makeWindow,
} from "@harpia/shared/usageFormat";
import { usesChatGptSharing } from "@harpia/shared/usageLimits";
import type { MergedUsage } from "@harpia/shared/usageMerge";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { useGT, useLocale, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { usePrimarySettings } from "../../hooks/useSettings";
import { shortcutLabelForCommand } from "../../keybindings";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useUsage } from "../../state/usage";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveHour12 } from "../../timestampFormat";
import { AppRouteModal } from "../AppRouteModal";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { ScrollArea } from "../ui/scroll-area";
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";
import { UsageActionsTab } from "./UsageActionsTab";
import { UsageHeader } from "./UsageHeader";
import { UsageLimitsTab } from "./UsageLimitsTab";
import { UsageModelDialog } from "./UsageModelDialog";
import { UsageOverviewSkeleton, UsageOverviewTab } from "./UsageOverviewTab";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { UsageScopesTab } from "./UsageScopesTab";
import { UsageSessionsTab } from "./UsageSessionsTab";
import {
  readUsagePagePreferences,
  resolveInitialUsageTab,
  saveUsagePagePreferences,
  type UsagePagePreferences,
  type UsageTab,
} from "./usagePagePreferences";
import {
  METRIC_OPTIONS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  resolveUsageTabForCommand,
  type UsageMetric,
} from "./usageShortcuts";

export interface UsageRouteSearch {
  readonly tab?: UsageTab | undefined;
  readonly env?: EnvironmentId | undefined;
}

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

/** Keep dialog selection outside UsagePage so opening/closing rerenders only its host. */
const selectedUsageModelKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("usage:selected-model-key"),
);

function selectUsageModel(key: string | null): void {
  appAtomRegistry.set(selectedUsageModelKeyAtom, key);
}

function UsageModelDialogHost({
  models,
  onSetPrice,
  ...dialogProps
}: Omit<Parameters<typeof UsageModelDialog>[0], "model" | "onSetPrice" | "onClose"> & {
  readonly models: MergedUsage["models"];
  readonly onSetPrice: (model: string) => void;
}) {
  const selectedKey = useAtomValue(selectedUsageModelKeyAtom);
  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- clears the shared selected-model atom on unmount
  useEffect(() => () => selectUsageModel(null), []);
  const model =
    selectedKey === null
      ? undefined
      : models.find((candidate) => `${candidate.provider}:${candidate.model}` === selectedKey);
  if (model === undefined) return null;
  return (
    <UsageModelDialog
      {...dialogProps}
      model={model}
      onSetPrice={() => {
        selectUsageModel(null);
        onSetPrice(model.model);
      }}
      onClose={() => selectUsageModel(null)}
    />
  );
}

export function UsagePage({
  search,
  onSearchChange,
}: {
  readonly search?: UsageRouteSearch;
  readonly onSearchChange?: (next: UsageRouteSearch) => void;
} = {}) {
  const [preferences, setPreferences] = useState(readUsagePagePreferences);
  const [tabState, setTabState] = useState<{
    readonly fromSearch: UsageTab | undefined;
    readonly tab: UsageTab;
  }>(() => ({
    fromSearch: search?.tab,
    tab: resolveInitialUsageTab(preferences, search?.tab),
  }));
  const [envState, setEnvState] = useState<{
    readonly fromSearch: EnvironmentId | undefined;
    readonly env: EnvironmentId | null;
  }>(() => ({
    fromSearch: search?.env,
    env: search?.env ?? null,
  }));
  const [focusedSessionThreadId, setFocusedSessionThreadId] = useState<string | null>(null);

  const activeTab: UsageTab =
    tabState.fromSearch === search?.tab ? tabState.tab : (search?.tab ?? tabState.tab);
  const telemetryEnvOverride: EnvironmentId | null =
    envState.fromSearch === search?.env ? envState.env : (search?.env ?? envState.env);

  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();

  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };

  const [windowSelection, setWindowSelection] = useState(() => ({
    days: preferences.windowDays,
    window: makeWindow(
      preferences.windowDays,
      undefined,
      preferences.windowDays === 1 ? "hour" : "day",
    ),
  }));
  const metric = preferences.metric;
  const showingOverview = activeTab === "overview";
  const showingLimits = activeTab === "limits";
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const telemetryTabRefreshRef = useRef<{ readonly refresh: () => void } | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const { days: windowDays, window } = windowSelection;
  const isPast24Hours = windowDays === 1;
  const {
    merged: answeredUsage,
    environments,
    selectedEnvironments,
    shown,
    isPartial,
    refresh,
  } = useUsage(window, selectedEnvironmentIds, hiddenProviders);
  const merged = shown?.merged ?? answeredUsage;
  const shownWindow = shown?.window ?? window;
  const shownHourly = shownWindow.resolution === "hour";
  const refreshingUsage = isRefreshing && showingOverview;
  const showingKept = shown !== null && shown.window !== window;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const resolvedTelemetryEnvironment = (() => {
    if (
      telemetryEnvOverride !== null &&
      environments.some((environment) => environment.environmentId === telemetryEnvOverride)
    ) {
      return (
        environments.find((environment) => environment.environmentId === telemetryEnvOverride) ??
        null
      );
    }
    if (
      primaryEnvironmentId !== null &&
      environments.some((environment) => environment.environmentId === primaryEnvironmentId)
    ) {
      return (
        environments.find((environment) => environment.environmentId === primaryEnvironmentId) ??
        null
      );
    }
    return environments.find((environment) => environment.isConnected) ?? environments[0] ?? null;
  })();
  const telemetryEnvironmentId =
    resolvedTelemetryEnvironment?.environmentId ?? telemetryEnvOverride;
  const telemetryEnvironmentLabel =
    resolvedTelemetryEnvironment?.label ??
    (telemetryEnvOverride !== null ? String(telemetryEnvOverride) : null);

  const accessPrompts: UsageAccessPrompt[] = selectedEnvironments.flatMap((environment) =>
    environment.accessRequests.map((request) => ({
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
      instanceId: request.instanceId,
      driver: request.driver,
    })),
  );

  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    const nextPreferences = { ...preferences, ...patch };
    setPreferences(nextPreferences);
    saveUsagePagePreferences(nextPreferences);
  };

  const selectTab = (nextTab: UsageTab) => {
    setTabState({ fromSearch: search?.tab, tab: nextTab });
    if (nextTab === "limits") {
      setLimitsNow(Date.now());
      updatePreferences({ tab: "limits", metric: "limits" });
    } else if (nextTab === "overview") {
      updatePreferences({
        tab: "overview",
        metric: preferences.metric === "limits" ? "cost" : preferences.metric,
      });
    } else {
      updatePreferences({ tab: nextTab });
    }
    onSearchChange?.({
      tab: nextTab,
      ...(telemetryEnvOverride !== null ? { env: telemetryEnvOverride } : {}),
    });
  };

  const selectTelemetryEnvironment = (nextEnvironmentId: EnvironmentId) => {
    setEnvState({ fromSearch: search?.env, env: nextEnvironmentId });
    onSearchChange?.({
      tab: activeTab,
      env: nextEnvironmentId,
    });
  };

  const selectWindow = (days: number) => {
    if (!isUsageWindowDays(days)) return;
    updatePreferences({ windowDays: days });
    setWindowSelection({
      days,
      window: makeWindow(days, undefined, days === 1 ? "hour" : "day"),
    });
  };

  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") {
      selectTab("limits");
      return;
    }
    setTabState({ fromSearch: search?.tab, tab: "overview" });
    updatePreferences({ metric: nextMetric, tab: "overview" });
    onSearchChange?.({
      tab: "overview",
      ...(telemetryEnvOverride !== null ? { env: telemetryEnvOverride } : {}),
    });
  };

  const refreshLimits = (automatic = false) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) return;
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshUsageLimits(
              environmentId,
              () =>
                refreshProviders({
                  environmentId,
                  input: { limitsOnly: true, fresh: !automatic },
                }),
              automatic,
            );
          }
        }),
      ),
    ).then((result) => {
      setLimitsNow(Date.now());
      if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
    });

  const onUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;

    const command = resolveUsageShortcut(event, keybindings);
    if (command === "usage.open") {
      event.preventDefault();
      event.stopPropagation();
      modalActionsRef.current?.close();
      return;
    }
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    const telemetryTab = metricOption ? null : resolveUsageTabForCommand(command);
    if (!metricOption && !periodOption && !telemetryTab) return;

    event.preventDefault();
    event.stopPropagation();
    if (metricOption) selectMetric(metricOption.value);
    else if (telemetryTab) selectTab(telemetryTab);
    if (periodOption && showingOverview) selectWindow(periodOption.days);
  });

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- window capture keydown listener for usage metric, period, and close shortcuts
  useEffect(() => {
    globalThis.window.addEventListener("keydown", onUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onUsageKeyDown, true);
  }, []);

  const refreshActiveTab = () => {
    if (refreshingRef.current) return;

    if (showingLimits) {
      refreshingRef.current = true;
      setIsRefreshing(true);
      void refreshLimits().finally(() => {
        refreshingRef.current = false;
        setIsRefreshing(false);
      });
      return;
    }

    if (!showingOverview) {
      telemetryTabRefreshRef.current?.refresh();
      return;
    }

    if (telemetryEnvironmentId !== null) {
      appAtomRegistry.refresh(
        serverEnvironment.telemetry.overview({
          environmentId: telemetryEnvironmentId,
          input: {},
        }),
      );
    }

    const nextWindow = makeWindow(windowDays, undefined, isPast24Hours ? "hour" : "day");
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, window: nextWindow });
    }
    refreshingRef.current = true;
    setIsRefreshing(true);
    void refresh(nextWindow).finally(() => {
      refreshingRef.current = false;
      setIsRefreshing(false);
    });
  };

  const connectedLimitsEnvironments = environmentIdsKey(
    [...presentations]
      .filter(
        ([environmentId, presentation]) =>
          presentation.connection.phase === "connected" &&
          presentation.serverConfig !== null &&
          (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
      )
      .map(([environmentId]) => environmentId),
  );
  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });
  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- refreshes provider limits from the server when the connected environment set changes
  useEffect(() => {
    if (showingLimits && connectedLimitsEnvironments) autoRefreshLimits();
  }, [showingLimits, connectedLimitsEnvironments]);

  const days = enumerateDays(shownWindow.sinceDay, shownWindow.untilDay);
  const hours =
    shownWindow.sinceTime === undefined || shownWindow.untilTime === undefined
      ? []
      : enumerateHourStarts(shownWindow.sinceTime, shownWindow.untilTime);
  const showChatGptSharing =
    !hiddenProviders.has("codex") &&
    [...presentationsWithProviders].some(
      ([id, presentation]) =>
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
        (presentation.serverConfig?.providers ?? []).some(usesChatGptSharing),
    );

  const windowLabel =
    shownHourly && shownWindow.sinceTime !== undefined && shownWindow.untilTime !== undefined
      ? gt`${{ start: formatDateTimeShort(shownWindow.sinceTime, shownWindow.timeZone, hour12, locale) }} to ${{ end: formatDateTimeShort(shownWindow.untilTime, shownWindow.timeZone, hour12, locale) }}`
      : gt`${{ start: formatDayShort(shownWindow.sinceDay, locale) }} to ${{ end: formatDayShort(shownWindow.untilDay, locale) }}`;

  const handleInspectSession = (threadId: string) => {
    setFocusedSessionThreadId(threadId);
    selectTab("sessions");
  };

  return (
    <AppRouteModal label={gt`Usage`} actionsRef={modalActionsRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <UsageHeader
          activeTab={activeTab}
          onSelectTab={selectTab}
          environments={environments}
          selectedEnvironments={selectedEnvironments}
          selectedEnvironmentIds={selectedEnvironmentIds}
          onEnvironmentSelectionChange={setSelectedEnvironmentIds}
          telemetryEnvironmentId={telemetryEnvironmentId}
          onTelemetryEnvironmentChange={selectTelemetryEnvironment}
          hiddenProviders={hiddenProviders}
          onHiddenProvidersChange={(next) => updatePreferences({ hiddenProviders: next })}
          metric={metric}
          onSelectMetric={selectMetric}
          windowDays={windowDays}
          onSelectWindow={selectWindow}
          windowLabel={windowLabel}
          isRefreshing={isRefreshing}
          refreshingUsage={refreshingUsage}
          isPartial={isPartial}
          canReadDiagnostics={canReadDiagnostics}
          duplicateSources={merged.duplicateSources}
          contractMismatches={merged.contractMismatches}
          onRefresh={refreshActiveTab}
          onOpenModelPrices={() => setPriceDialog({})}
          shortcutTitle={shortcutTitle}
        />

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {(showingOverview || showingLimits) && accessPrompts.length > 0 ? (
              <UsageAccessQuestion prompts={accessPrompts} />
            ) : activeTab === "limits" ? (
              <UsageLimitsTab
                environments={environments}
                selectedEnvironments={selectedEnvironments}
                selectedEnvironmentIds={selectedEnvironmentIds}
                hiddenProviders={hiddenProviders}
                limitsNow={limitsNow}
              />
            ) : activeTab === "actions" ? (
              <UsageActionsTab
                environmentId={telemetryEnvironmentId}
                environmentLabel={telemetryEnvironmentLabel}
                onInspectSession={handleInspectSession}
                refreshRef={telemetryTabRefreshRef}
              />
            ) : activeTab === "sessions" ? (
              <UsageSessionsTab
                environmentId={telemetryEnvironmentId}
                environmentLabel={telemetryEnvironmentLabel}
                initialThreadId={focusedSessionThreadId}
                refreshRef={telemetryTabRefreshRef}
              />
            ) : activeTab === "scopes" ? (
              <UsageScopesTab
                environmentId={telemetryEnvironmentId}
                environmentLabel={telemetryEnvironmentLabel}
                refreshRef={telemetryTabRefreshRef}
              />
            ) : selectedEnvironments.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {environments.length === 0
                  ? gt`Connect an environment to see usage.`
                  : gt`Select an environment to see usage.`}
              </p>
            ) : shown === null ? (
              <UsageOverviewSkeleton />
            ) : !canReadDiagnostics ? (
              <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
                {selectedEnvironments.map((environment) => (
                  <p key={environment.environmentId}>
                    {selectedEnvironments.length > 1
                      ? gt`${{ environment: environment.label }}: ${{ error: environment.error }}`
                      : environment.error}
                  </p>
                ))}
              </div>
            ) : (
              <UsageOverviewTab
                merged={merged}
                shownWindow={shownWindow}
                hour12={hour12}
                days={days}
                hours={hours}
                showingKept={showingKept}
                metric={metric === "tokens" ? "tokens" : "cost"}
                selectedEnvironments={selectedEnvironments}
                hiddenProviders={hiddenProviders}
                refreshingUsage={refreshingUsage}
                showChatGptSharing={showChatGptSharing}
                telemetryEnvironmentId={telemetryEnvironmentId}
                telemetryEnvironmentLabel={telemetryEnvironmentLabel}
                onSelectModel={selectUsageModel}
                onNavigateTab={selectTab}
              />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>

      {showingOverview ? (
        <UsageModelDialogHost
          models={merged.models}
          environments={shown?.environments ?? selectedEnvironments}
          metric={metric === "tokens" ? "tokens" : "cost"}
          chartWindow={{
            days,
            hours,
            resolution: shownHourly ? "hour" : "day",
            timeZone: shownWindow.timeZone,
            referenceTime: shownWindow.untilTime,
            hour12,
          }}
          onSetPrice={(model) => setPriceDialog({ model })}
        />
      ) : null}

      {priceDialog ? (
        <UsagePriceOverrides
          usage={environments}
          initialSelectedEnvironmentIds={selectedEnvironmentIds}
          initialModel={priceDialog.model}
          onOpenChange={(open) => {
            if (!open) setPriceDialog(null);
          }}
        />
      ) : null}
    </AppRouteModal>
  );
}
