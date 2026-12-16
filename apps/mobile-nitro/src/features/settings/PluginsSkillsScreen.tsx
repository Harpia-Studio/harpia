import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@harpia/client-runtime/state/runtime";
import type {
  PluginCatalogItem,
  PluginsContextBudget,
  PluginSkillBrief,
  PluginSkillEntry,
  PluginSourceSummary,
  SkillInvocationMode,
  SkillInvocationModeUpdate,
} from "@harpia/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage, TextBlock } from "./controls.tsx";
import { EnvironmentPicker, type SettingsTarget, useSettingsTarget } from "./EnvironmentPicker.tsx";

export function PluginsSkillsScreen() {
  const m = useMessages();
  const { targets, target } = useSettingsTarget();
  return (
    <SettingsPage>
      {target === null ? (
        <Note>{m(msg("Select a connected environment."))}</Note>
      ) : (
        <>
          <EnvironmentPicker targets={targets} selected={target} />
          <EnvironmentPluginsSkills key={target.environmentId} target={target} />
        </>
      )}
    </SettingsPage>
  );
}

function EnvironmentPluginsSkills(props: { readonly target: SettingsTarget }) {
  const { environmentId, label } = props.target;
  const m = useMessages();
  const overviewResult = useAtomValue(
    serverEnvironment.pluginsOverview({ environmentId, input: {} }),
  );
  const overview = AsyncResult.getOrElse(overviewResult, () => null);
  const canSetSkillMode = useAtomValue(
    serverEnvironment.pluginsSetSkillMode.permissionAtom(environmentId),
  );
  const canSetPluginSkillsMode = useAtomValue(
    serverEnvironment.pluginsSetPluginSkillsMode.permissionAtom(environmentId),
  );
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runMutation = async (
    key: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ): Promise<boolean> => {
    if (pendingKey !== null) return false;
    setPendingKey(key);
    setError(null);
    const result = await command();
    setPendingKey(null);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg("Could not update skill invocation mode.")),
      );
    }
    return false;
  };

  const setSkillMode = (skillName: string, mode: SkillInvocationModeUpdate): Promise<boolean> => {
    if (!canSetSkillMode) return Promise.resolve(false);
    return runMutation(`skill:${skillName}`, () =>
      runAtomCommand(appAtomRegistry, serverEnvironment.pluginsSetSkillMode, {
        environmentId,
        input: { skillName, mode },
      }),
    );
  };

  const setPluginSkillsMode = (
    sourceId: string,
    pluginName: string,
    mode: SkillInvocationModeUpdate,
  ) => {
    if (!canSetPluginSkillsMode) return;
    void runMutation(`plugin:${sourceId}:${pluginName}:${mode}`, () =>
      runAtomCommand(appAtomRegistry, serverEnvironment.pluginsSetPluginSkillsMode, {
        environmentId,
        input: { sourceId, pluginName, mode },
      }),
    );
  };

  if (overviewResult._tag === "Failure") {
    return (
      <GroupedSection title={label}>
        <TextBlock
          title={m(msg("Could not load plugins and skills"))}
          lines={[
            m(msg("Check that this session has permission to view plugins on this environment.")),
          ]}
          tone="danger"
        />
      </GroupedSection>
    );
  }

  if (overview === null) {
    return (
      <GroupedSection title={label}>
        <TextBlock lines={[m(msg("Loading plugins and skills..."))]} />
      </GroupedSection>
    );
  }

  const installedPlugins: ReadonlyArray<{
    readonly source: PluginSourceSummary;
    readonly plugin: PluginCatalogItem;
  }> = overview.sources.flatMap((source) =>
    source.plugins.filter((plugin) => plugin.installed).map((plugin) => ({ source, plugin })),
  );
  const busy = pendingKey !== null;
  const isEmpty =
    installedPlugins.length === 0 &&
    overview.standaloneSkills.length === 0 &&
    overview.discoveredSkills.length === 0;

  return (
    <View layout={{ gap: 28 }}>
      {error === null ? null : <Note tone="danger">{error}</Note>}
      {!canSetSkillMode && !canSetPluginSkillsMode ? (
        <Note>
          {m(msg("This session can view plugins and skills but cannot change their modes."))}
        </Note>
      ) : null}
      {overview.contextBudget === undefined ? null : (
        <ContextBudgetCard budget={overview.contextBudget} />
      )}
      {isEmpty ? (
        <GroupedSection title={label}>
          <TextBlock
            title={m(msg("No plugins or skills"))}
            lines={[
              m(
                msg(
                  "Install plugins or add skills in web or desktop Settings to manage their invocation modes here.",
                ),
              ),
            ]}
          />
        </GroupedSection>
      ) : null}
      {installedPlugins.map(({ source, plugin }) => (
        <InstalledPluginSection
          key={`${source.id}:${plugin.pluginId}`}
          source={source}
          plugin={plugin}
          canSetSkillMode={canSetSkillMode}
          canSetPluginSkillsMode={canSetPluginSkillsMode}
          busy={busy}
          onSetSkillMode={setSkillMode}
          onSetPluginSkillsMode={setPluginSkillsMode}
        />
      ))}
      {overview.standaloneSkills.length > 0 ? (
        <SkillListSection
          title={m(msg("Standalone skills"))}
          skills={overview.standaloneSkills}
          canSetSkillMode={canSetSkillMode}
          busy={busy}
          onSetSkillMode={setSkillMode}
        />
      ) : null}
      {overview.discoveredSkills.length > 0 ? (
        <SkillListSection
          title={m(msg("Discovered skills"))}
          skills={overview.discoveredSkills}
          canSetSkillMode={canSetSkillMode}
          busy={busy}
          onSetSkillMode={setSkillMode}
        />
      ) : null}
    </View>
  );
}

function ContextBudgetCard(props: { readonly budget: PluginsContextBudget }) {
  const { budget } = props;
  const theme = useTheme();
  const m = useMessages();
  const ratio =
    budget.budgetThresholdChars > 0 ? budget.autoCharCount / budget.budgetThresholdChars : 0;
  const filledPercent = Math.max(0, Math.min(100, ratio * 100));
  const overBudget = budget.autoCharCount >= budget.budgetThresholdChars;
  const nearBudget = !overBudget && budget.autoCharCount >= budget.warningThresholdChars;
  const barColor = overBudget ? theme.danger : nearBudget ? theme.warning : theme.primary;

  return (
    <GroupedSection title={m(msg("Context budget"))}>
      <View
        layout={{ gap: 12, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}
      >
        <View
          layout={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
          }}
        >
          <Text fontSize={15} color={theme.foreground} layout={{ flex: 1 }}>
            {m(msg("Auto-loaded descriptions"))}
          </Text>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={overBudget ? theme.danger : nearBudget ? theme.warning : theme.secondary}
          >
            {m(
              msg`${{ used: budget.autoCharCount.toLocaleString() }} / ${{ budget: budget.budgetThresholdChars.toLocaleString() }} chars`,
            )}
          </Text>
        </View>
        <View
          layout={{ height: 8, flexDirection: "row", overflow: "hidden" }}
          style={{ background: theme.subtleStrong, cornerRadius: 4 }}
        >
          {filledPercent > 0 ? (
            <View layout={{ flex: filledPercent }} style={{ background: barColor }} />
          ) : null}
          {filledPercent < 100 ? <View layout={{ flex: 100 - filledPercent }} /> : null}
        </View>
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          <Text fontSize={13} color={theme.secondary}>
            {m(msg`Auto: ${{ count: budget.autoSkillCount }}`)}
          </Text>
          <Text fontSize={13} color={theme.secondary}>
            {m(msg`Slash only: ${{ count: budget.slashOnlySkillCount }}`)}
          </Text>
          <Text fontSize={13} color={theme.secondary}>
            {m(msg`Off: ${{ count: budget.offSkillCount }}`)}
          </Text>
        </View>
        {overBudget ? (
          <Text fontSize={13} color={theme.danger} numberOfLines={0} lineHeight={18}>
            {m(msg("Over budget. Switch rarely used skills to Slash only or Off to free context."))}
          </Text>
        ) : nearBudget ? (
          <Text fontSize={13} color={theme.warning} numberOfLines={0} lineHeight={18}>
            {m(msg("Approaching budget. Switch rarely used skills to Slash only to save context."))}
          </Text>
        ) : null}
      </View>
    </GroupedSection>
  );
}

function InstalledPluginSection(props: {
  readonly source: PluginSourceSummary;
  readonly plugin: PluginCatalogItem;
  readonly canSetSkillMode: boolean;
  readonly canSetPluginSkillsMode: boolean;
  readonly busy: boolean;
  readonly onSetSkillMode: (skillName: string, mode: SkillInvocationModeUpdate) => Promise<boolean>;
  readonly onSetPluginSkillsMode: (
    sourceId: string,
    pluginName: string,
    mode: SkillInvocationModeUpdate,
  ) => void;
}) {
  const { source, plugin } = props;
  const m = useMessages();
  const displayName = plugin.displayName ?? plugin.name;
  const sectionTitle =
    source.name === displayName ? displayName : `${displayName} · ${source.name}`;
  const bulkDisabled = !props.canSetPluginSkillsMode || props.busy;

  if (plugin.skills.length === 0) {
    return (
      <GroupedSection title={sectionTitle}>
        <TextBlock lines={[m(msg("This plugin has no skills."))]} />
      </GroupedSection>
    );
  }

  return (
    <GroupedSection title={sectionTitle}>
      <View
        key="bulk-actions"
        layout={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        <Button
          compact
          label={m(msg("Set all Slash-only"))}
          disabled={bulkDisabled}
          onPress={() => props.onSetPluginSkillsMode(source.id, plugin.name, "slash_only")}
        />
        <Button
          compact
          label={m(msg("Set all Auto"))}
          disabled={bulkDisabled}
          onPress={() => props.onSetPluginSkillsMode(source.id, plugin.name, "auto")}
        />
        <Button
          compact
          tone="text"
          label={m(msg("Reset to defaults"))}
          disabled={bulkDisabled}
          onPress={() => props.onSetPluginSkillsMode(source.id, plugin.name, "default")}
        />
      </View>
      {plugin.skills.map((skill) => (
        <SkillModeRow
          key={skill.name}
          skill={skill}
          fallbackEnabled={plugin.enabled}
          canSetSkillMode={props.canSetSkillMode}
          busy={props.busy}
          onSelectMode={(mode) => props.onSetSkillMode(skill.name, mode)}
        />
      ))}
    </GroupedSection>
  );
}

function SkillListSection(props: {
  readonly title: string;
  readonly skills: ReadonlyArray<PluginSkillEntry>;
  readonly canSetSkillMode: boolean;
  readonly busy: boolean;
  readonly onSetSkillMode: (skillName: string, mode: SkillInvocationModeUpdate) => Promise<boolean>;
}) {
  return (
    <GroupedSection title={props.title}>
      {props.skills.map((skill) => (
        <SkillModeRow
          key={skill.name}
          skill={skill}
          fallbackEnabled={skill.enabled}
          canSetSkillMode={props.canSetSkillMode}
          busy={props.busy}
          onSelectMode={(mode) => props.onSetSkillMode(skill.name, mode)}
        />
      ))}
    </GroupedSection>
  );
}

function SkillModeRow(props: {
  readonly skill: PluginSkillBrief | PluginSkillEntry;
  readonly fallbackEnabled: boolean;
  readonly canSetSkillMode: boolean;
  readonly busy: boolean;
  readonly onSelectMode: (mode: SkillInvocationMode) => Promise<boolean>;
}) {
  const { skill } = props;
  const theme = useTheme();
  const m = useMessages();
  const [resetKey, setResetKey] = useState(0);
  const currentMode: SkillInvocationMode =
    skill.invocationMode ?? (props.fallbackEnabled ? "auto" : "off");
  const modeOptions: ReadonlyArray<{
    readonly value: SkillInvocationMode;
    readonly label: string;
  }> = [
    { value: "auto", label: m(msg({ context: "skill invocation mode" })`Auto`) },
    { value: "slash_only", label: m(msg({ context: "skill invocation mode" })`Slash only`) },
    { value: "off", label: m(msg({ context: "skill invocation mode" })`Off`) },
  ];
  const currentModeLabel =
    modeOptions.find((option) => option.value === currentMode)?.label ?? currentMode;

  return (
    <View
      layout={{ gap: 10, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} layout={{ flex: 1 }}>
          {skill.name}
        </Text>
        {skill.descriptionCharCount === undefined ? null : (
          <Text fontSize={13} color={theme.muted}>
            {m(msg`${{ count: skill.descriptionCharCount.toLocaleString() }} chars`)}
          </Text>
        )}
      </View>
      {skill.description ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={2} lineHeight={19}>
          {skill.description}
        </Text>
      ) : null}
      {skill.frontmatterUserInvocationOnly === true ? (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("Default from skill frontmatter: Slash only"))}
        </Text>
      ) : null}
      {props.canSetSkillMode ? (
        <View style={props.busy ? { opacity: 0.5 } : undefined}>
          <SegmentedControl
            key={resetKey}
            compact
            options={modeOptions}
            selected={currentMode}
            onSelect={(nextMode) => {
              if (nextMode === currentMode) return;
              if (props.busy) {
                setResetKey((k) => k + 1);
                return;
              }
              void props.onSelectMode(nextMode).then((ok) => {
                if (!ok) {
                  setResetKey((k) => k + 1);
                }
              });
            }}
          />
        </View>
      ) : (
        <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
          {currentModeLabel}
        </Text>
      )}
    </View>
  );
}
