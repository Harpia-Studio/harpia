import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  PluginCatalogItem,
  PluginSkillBrief,
  PluginSkillEntry,
  PluginsContextBudget,
  PluginsOverview,
  PluginSourceSummary,
  SkillInvocationMode,
  SkillInvocationModeUpdate,
} from "@harpia/contracts";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const DEFAULT_WARNING_THRESHOLD_CHARS = 8_000;
const DEFAULT_BUDGET_THRESHOLD_CHARS = 12_000;

function resolveBriefMode(skill: PluginSkillBrief): SkillInvocationMode {
  return skill.invocationMode ?? (skill.frontmatterUserInvocationOnly ? "slash_only" : "auto");
}

function resolveEntryMode(skill: PluginSkillEntry): SkillInvocationMode {
  if (skill.invocationMode) return skill.invocationMode;
  if (!skill.enabled) return "off";
  return skill.frontmatterUserInvocationOnly ? "slash_only" : "auto";
}

function resolveContextBudget(overview: PluginsOverview): PluginsContextBudget {
  if (overview.contextBudget) return overview.contextBudget;
  let autoCharCount = 0;
  let autoSkillCount = 0;
  let slashOnlySkillCount = 0;
  let offSkillCount = 0;
  const seen = new Set<string>();

  const record = (name: string, mode: SkillInvocationMode, chars: number) => {
    const key = name.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (mode === "auto") {
      autoSkillCount += 1;
      autoCharCount += chars;
    } else if (mode === "slash_only") {
      slashOnlySkillCount += 1;
    } else {
      offSkillCount += 1;
    }
  };

  for (const source of overview.sources) {
    for (const plugin of source.plugins) {
      if (!plugin.installed) continue;
      for (const skill of plugin.skills) {
        record(skill.name, resolveBriefMode(skill), skill.descriptionCharCount ?? 0);
      }
    }
  }
  for (const skill of overview.standaloneSkills) {
    record(skill.name, resolveEntryMode(skill), skill.descriptionCharCount ?? 0);
  }
  for (const skill of overview.discoveredSkills) {
    record(skill.name, resolveEntryMode(skill), skill.descriptionCharCount ?? 0);
  }

  return {
    autoCharCount,
    autoSkillCount,
    slashOnlySkillCount,
    offSkillCount,
    warningThresholdChars: DEFAULT_WARNING_THRESHOLD_CHARS,
    budgetThresholdChars: DEFAULT_BUDGET_THRESHOLD_CHARS,
  };
}

export function SettingsPluginsSkillsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`Plugins & skills`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentPluginsSkillsSection
              key={environment.environmentId}
              environment={environment}
              showEnvironmentHeader={selectedTargets.length > 1}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentPluginsSkillsSection(props: {
  readonly environment: SettingsTarget;
  readonly showEnvironmentHeader: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = props.environment.environmentId;
  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.pluginsOverview({ environmentId, input: {} }),
  );
  const canSetSkillMode = useAtomValue(
    serverEnvironment.pluginsSetSkillMode.permissionAtom(environmentId),
  );
  const canSetPluginMode = useAtomValue(
    serverEnvironment.pluginsSetPluginSkillsMode.permissionAtom(environmentId),
  );
  const canManage = canSetSkillMode && canSetPluginMode;

  const setSkillMode = useAtomCommand(serverEnvironment.pluginsSetSkillMode, {
    reportFailure: false,
  });
  const setPluginSkillsMode = useAtomCommand(serverEnvironment.pluginsSetPluginSkillsMode, {
    reportFailure: false,
  });

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [mutationError, setMutationError] = useState<string | null>(null);

  const setBusy = (key: string, active: boolean) => {
    setBusyKeys((current) => {
      const next = new Set(current);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const handleSetSkillMode = async (skillName: string, mode: SkillInvocationMode) => {
    if (!canManage) return;
    const key = `skill:${skillName.toLowerCase()}`;
    if (busyKeys.has(key)) return;
    setMutationError(null);
    setBusy(key, true);
    const result = await setSkillMode({ environmentId, input: { skillName, mode } });
    setBusy(key, false);
    if (result._tag === "Failure") {
      setMutationError(formatEnvironmentQueryError(result.cause, m));
    }
  };

  const handleSetPluginSkillsMode = async (
    sourceId: string,
    pluginName: string,
    mode: SkillInvocationModeUpdate,
  ) => {
    if (!canManage) return;
    const key = `plugin:${sourceId}:${pluginName}`;
    if (busyKeys.has(key)) return;
    setMutationError(null);
    setBusy(key, true);
    const result = await setPluginSkillsMode({
      environmentId,
      input: { sourceId, pluginName, mode },
    });
    setBusy(key, false);
    if (result._tag === "Failure") {
      setMutationError(formatEnvironmentQueryError(result.cause, m));
    }
  };

  if (overviewQuery.data === null && overviewQuery.isPending) {
    return (
      <SettingsSection title={props.showEnvironmentHeader ? props.environment.label : undefined}>
        <View className="items-center justify-center py-8">
          <AppActivityIndicator />
        </View>
      </SettingsSection>
    );
  }

  if (overviewQuery.error && overviewQuery.data === null) {
    return (
      <SettingsSection title={props.showEnvironmentHeader ? props.environment.label : undefined}>
        <View className="gap-3 p-4">
          <Notice tone="danger" icon="exclamationmark.circle" message={overviewQuery.error} />
          <Button
            label={gt`Retry`}
            tone="secondary"
            size="compact"
            onPress={overviewQuery.refresh}
          />
        </View>
      </SettingsSection>
    );
  }

  const overview = overviewQuery.data;
  if (!overview) return null;

  const budget = resolveContextBudget(overview);
  const installedPlugins = overview.sources.flatMap((source) =>
    source.plugins.filter((plugin) => plugin.installed).map((plugin) => ({ source, plugin })),
  );
  const hasAnyItems =
    installedPlugins.length > 0 ||
    overview.standaloneSkills.length > 0 ||
    overview.discoveredSkills.length > 0;

  return (
    <View className="gap-5">
      {props.showEnvironmentHeader ? (
        <Text textRole="headline" className="px-1 font-harpia-semibold text-foreground">
          {props.environment.label}
        </Text>
      ) : null}

      {!canManage ? (
        <Notice
          icon={{ ios: "lock", android: "lock" }}
          message={gt`This session can view ${{ environment: props.environment.label }}'s plugins and skills but cannot change invocation modes.`}
        />
      ) : null}

      {mutationError ? (
        <Notice
          tone="danger"
          icon="exclamationmark.circle"
          message={mutationError}
          onDismiss={() => setMutationError(null)}
        />
      ) : null}

      <ContextBudgetSection budget={budget} />

      {!hasAnyItems ? (
        <SettingsSection>
          <View className="gap-1 p-4">
            <Text className="font-harpia-medium text-sm text-foreground">
              <T>No plugins or skills installed.</T>
            </Text>
            <Text className="text-xs text-foreground-muted">
              <T>
                Install plugin repositories or skills from web or desktop Settings, then manage
                their invocation modes here.
              </T>
            </Text>
          </View>
        </SettingsSection>
      ) : null}

      {installedPlugins.length > 0 ? (
        <View className="gap-4">
          {installedPlugins.map(({ source, plugin }) => {
            const pluginKey = `plugin:${source.id}:${plugin.name}`;
            const pluginBusy = busyKeys.has(pluginKey);
            return (
              <InstalledPluginCard
                key={`${source.id}:${plugin.pluginId}`}
                environmentId={environmentId}
                source={source}
                plugin={plugin}
                canManage={canManage}
                pluginBusy={pluginBusy}
                busyKeys={busyKeys}
                onSetPluginMode={(mode) => handleSetPluginSkillsMode(source.id, plugin.name, mode)}
                onSetSkillMode={handleSetSkillMode}
              />
            );
          })}
        </View>
      ) : null}

      {overview.standaloneSkills.length > 0 ? (
        <SettingsSection title={gt`Managed skills`}>
          {overview.standaloneSkills.map((skill, index) => (
            <SkillModeRow
              key={`standalone:${skill.name}:${skill.path}`}
              name={skill.name}
              description={skill.description}
              descriptionCharCount={skill.descriptionCharCount}
              mode={resolveEntryMode(skill)}
              disabled={!canManage || busyKeys.has(`skill:${skill.name.toLowerCase()}`)}
              divider={index > 0}
              onSelectMode={(mode) => handleSetSkillMode(skill.name, mode)}
            />
          ))}
        </SettingsSection>
      ) : null}

      {overview.discoveredSkills.length > 0 ? (
        <SettingsSection title={gt`Discovered skills`}>
          {overview.discoveredSkills.map((skill, index) => (
            <SkillModeRow
              key={`discovered:${skill.name}:${skill.path}`}
              name={skill.name}
              description={skill.description}
              descriptionCharCount={skill.descriptionCharCount}
              mode={resolveEntryMode(skill)}
              disabled={!canManage || busyKeys.has(`skill:${skill.name.toLowerCase()}`)}
              divider={index > 0}
              onSelectMode={(mode) => handleSetSkillMode(skill.name, mode)}
            />
          ))}
        </SettingsSection>
      ) : null}
    </View>
  );
}

function ContextBudgetSection(props: { readonly budget: PluginsContextBudget }) {
  const gt = useGT();
  const { budget } = props;
  const ratio =
    budget.budgetThresholdChars > 0 ? budget.autoCharCount / budget.budgetThresholdChars : 0;
  const fillPercent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const isDanger = budget.autoCharCount >= budget.budgetThresholdChars;
  const isWarning = !isDanger && budget.autoCharCount >= budget.warningThresholdChars;

  const barToneClass = isDanger
    ? "bg-danger-foreground"
    : isWarning
      ? "bg-warning-foreground"
      : "bg-primary";

  const usageToneClass = isDanger
    ? "text-danger-foreground"
    : isWarning
      ? "text-warning-foreground"
      : "text-foreground";

  return (
    <SettingsSection title={gt`Context budget`}>
      <View className="gap-3 p-4">
        <View className="flex-row items-baseline justify-between gap-2">
          <Text textRole="footnote" className="font-harpia-medium text-foreground-muted">
            <T>Auto-loaded skill descriptions</T>
          </Text>
          <Text
            textRole="footnote"
            className={cn("font-harpia-semibold tabular-nums", usageToneClass)}
          >
            {gt`${{ used: budget.autoCharCount.toLocaleString() }} / ${{ limit: budget.budgetThresholdChars.toLocaleString() }} chars`}
          </Text>
        </View>

        <View
          accessibilityRole="progressbar"
          accessibilityLabel={gt`Context budget usage`}
          accessibilityValue={{
            min: 0,
            max: budget.budgetThresholdChars,
            now: Math.min(budget.autoCharCount, budget.budgetThresholdChars),
          }}
          className="h-2 w-full overflow-hidden rounded-full bg-border"
        >
          <View
            className={cn("h-full rounded-full", barToneClass)}
            style={{ width: `${fillPercent}%` }}
          />
        </View>

        <View className="flex-row flex-wrap gap-2">
          <Chip size="small" label={gt`Auto: ${{ count: budget.autoSkillCount }}`} />
          <Chip size="small" label={gt`Slash only: ${{ count: budget.slashOnlySkillCount }}`} />
          <Chip size="small" label={gt`Off: ${{ count: budget.offSkillCount }}`} />
        </View>

        {isDanger ? (
          <Text textRole="footnote" className="text-danger-foreground">
            <T>
              Auto-loaded skill descriptions exceed the recommended context budget. Switch rarely
              used skills to Slash only or Off.
            </T>
          </Text>
        ) : isWarning ? (
          <Text textRole="footnote" className="text-warning-foreground">
            <T>Auto-loaded skill descriptions are approaching the recommended context budget.</T>
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}

function InstalledPluginCard(props: {
  readonly environmentId: EnvironmentId;
  readonly source: PluginSourceSummary;
  readonly plugin: PluginCatalogItem;
  readonly canManage: boolean;
  readonly pluginBusy: boolean;
  readonly busyKeys: ReadonlySet<string>;
  readonly onSetPluginMode: (mode: SkillInvocationModeUpdate) => void;
  readonly onSetSkillMode: (skillName: string, mode: SkillInvocationMode) => void;
}) {
  const gt = useGT();
  const { source, plugin, canManage, pluginBusy, busyKeys } = props;
  const title = plugin.displayName ?? plugin.name;
  const skillCount = plugin.skills.length;
  const bulkDisabled = !canManage || pluginBusy || skillCount === 0;

  return (
    <SettingsSection
      title={title}
      trailing={
        <Text textRole="caption" className="text-foreground-muted">
          {gt`${plural({ count: skillCount }, { one: part`${{ count: skillCount }} skill`, other: part`${{ count: skillCount }} skills` })}`}
        </Text>
      }
      footer={source.name}
    >
      <View className="gap-2 border-b border-separator px-4 py-3">
        {plugin.description ? (
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {plugin.description}
          </Text>
        ) : null}
        <View className="flex-row flex-wrap items-center gap-2">
          <Chip
            size="small"
            label={gt`Set all Slash-only`}
            disabled={bulkDisabled}
            onPress={() => props.onSetPluginMode("slash_only")}
          />
          <Chip
            size="small"
            label={gt`Set all Auto`}
            disabled={bulkDisabled}
            onPress={() => props.onSetPluginMode("auto")}
          />
          <Chip
            size="small"
            label={gt`Reset to defaults`}
            disabled={bulkDisabled}
            onPress={() => props.onSetPluginMode("default")}
          />
          {pluginBusy ? <AppActivityIndicator size="small" /> : null}
        </View>
      </View>

      {plugin.skills.length === 0 ? (
        <View className="p-4">
          <Text textRole="footnote" className="text-foreground-muted">
            <T>This plugin does not declare any skills.</T>
          </Text>
        </View>
      ) : (
        plugin.skills.map((skill, index) => (
          <SkillModeRow
            key={`${plugin.pluginId}:${skill.name}:${skill.path}`}
            name={skill.name}
            description={skill.description}
            descriptionCharCount={skill.descriptionCharCount}
            mode={resolveBriefMode(skill)}
            disabled={!canManage || pluginBusy || busyKeys.has(`skill:${skill.name.toLowerCase()}`)}
            divider={index > 0}
            onSelectMode={(mode) => props.onSetSkillMode(skill.name, mode)}
          />
        ))
      )}
    </SettingsSection>
  );
}

function SkillModeRow(props: {
  readonly name: string;
  readonly description?: string;
  readonly descriptionCharCount?: number;
  readonly mode: SkillInvocationMode;
  readonly disabled: boolean;
  readonly divider: boolean;
  readonly onSelectMode: (mode: SkillInvocationMode) => void;
}) {
  const gt = useGT();
  const options = [
    { value: "auto" as const, label: gt({ context: "skill invocation mode" })`Auto` },
    { value: "slash_only" as const, label: gt({ context: "skill invocation mode" })`Slash only` },
    { value: "off" as const, label: gt({ context: "skill invocation mode" })`Off` },
  ];

  return (
    <View className={cn("gap-2.5 px-4 py-3", props.divider && "border-t border-separator")}>
      <View className="flex-row items-center justify-between gap-2">
        <Text
          className="min-w-0 flex-1 font-harpia-medium text-sm text-foreground"
          numberOfLines={1}
        >
          {props.name}
        </Text>
        {props.descriptionCharCount !== undefined ? (
          <Text textRole="caption" className="tabular-nums text-foreground-muted">
            {gt`${{ count: props.descriptionCharCount.toLocaleString() }} chars`}
          </Text>
        ) : null}
      </View>

      {props.description ? (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
          {props.description}
        </Text>
      ) : null}

      <View
        pointerEvents={props.disabled ? "none" : "auto"}
        className={props.disabled ? "opacity-50" : undefined}
      >
        <SegmentedControl
          variant="card"
          size="compact"
          options={options}
          selected={props.mode}
          onSelect={(nextMode) => {
            if (props.disabled || nextMode === props.mode) return;
            props.onSelectMode(nextMode);
          }}
        />
      </View>
    </View>
  );
}
