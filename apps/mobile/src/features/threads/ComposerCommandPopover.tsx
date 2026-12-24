import { hasContiguousPathSections } from "@harpia/client-runtime/composerThreadItems";
import {
  classifySkillForSlashMenuSection,
  formatProviderSkillPluginLabel,
  getProviderDisplayLabel,
  resolveProviderSkillSourceKind,
  type ProviderSkillSourceKind,
  type SlashMenuSectionMeta,
} from "@harpia/client-runtime/providerSkills";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ProviderDriverKind,
  PullRequestContextMetadata,
  ScopedThreadRef,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@harpia/contracts";
import type { ComposerTriggerKind } from "@harpia/shared/composerTrigger";
import { formatProviderSkillDisplayName } from "@harpia/shared/inlineSkills";
import { msg, useMessages } from "gt-react-native";
import { Fragment, memo } from "react";
import { Pressable, ScrollView, StyleSheet, View, type ViewStyle } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import { ProviderIcon } from "../../components/ProviderIcon";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import type { ModelOption } from "../../lib/modelOptions";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";
export type ComposerCommandItem =
  | {
      readonly id: string;
      readonly type: "pull-request";
      readonly pullRequest: PullRequestContextMetadata;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "path";
      readonly path: string;
      readonly kind: "file" | "directory";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "thread";
      readonly thread: ScopedThreadRef;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "environment";
      readonly environmentId: EnvironmentId;
      readonly machine: EnvironmentMachineKind;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "slash-command";
      readonly command: string;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "provider-slash-command";
      readonly provider?: ProviderDriverKind;
      readonly command: ServerProviderSlashCommand;
      readonly matchedSkill?: ServerProviderSkill;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "skill";
      readonly skill: ServerProviderSkill;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "model";
      readonly option: ModelOption;
      readonly label: string;
      readonly description: string;
    };

interface ComposerCommandPopoverProps {
  readonly items: ReadonlyArray<ComposerCommandItem>;
  readonly triggerKind: ComposerTriggerKind | null;
  readonly isQueryEmpty?: boolean;
  readonly isLoading: boolean;
  readonly error?: string | null;
  readonly onSelect: (item: ComposerCommandItem) => void;
}

function PopoverSurface(props: { readonly children: React.ReactNode; readonly style?: ViewStyle }) {
  const baseStyle: ViewStyle = {
    borderRadius: 16,
    overflow: "hidden",
    ...props.style,
  };

  return (
    <GlassSurface
      glassEffectStyle="clear"
      tintColorClassName="accent-glass-surface"
      style={baseStyle}
    >
      {props.children}
    </GlassSurface>
  );
}

const SKILL_SOURCE_SYMBOL_BY_KIND: Record<ProviderSkillSourceKind, AppSymbolName> = {
  app: "square.grid.2x2",
  repo: "folder",
  project: "folder",
  personal: "person.crop.circle",
  system: "gearshape",
  other: "cube",
};

const SKILL_SOURCE_LABEL_BY_KIND: Record<ProviderSkillSourceKind, string> = {
  app: msg("App Skill"),
  repo: msg("Repo Skill"),
  project: msg("Project Skill"),
  personal: msg("Personal Skill"),
  system: msg("System Skill"),
  other: msg("Provider Skill"),
};

function effectiveSkillOf(item: ComposerCommandItem): ServerProviderSkill | null {
  if (item.type === "skill") return item.skill;
  if (item.type === "provider-slash-command") return item.matchedSkill ?? null;
  return null;
}

function classifySlashSection(item: ComposerCommandItem): SlashMenuSectionMeta | null {
  if (item.type === "slash-command") return { key: "harpia", kind: "harpia" };
  if (item.type === "provider-slash-command") {
    return item.matchedSkill
      ? classifySkillForSlashMenuSection(item.matchedSkill)
      : { key: `provider:${item.provider ?? "provider"}`, kind: "provider" };
  }
  if (item.type === "skill") return classifySkillForSlashMenuSection(item.skill);
  return null;
}

function slashSectionTitle(
  meta: SlashMenuSectionMeta,
  item: ComposerCommandItem,
  resolve: MessageResolver,
): string {
  if (meta.kind === "harpia") return "Harpia";
  if (meta.kind === "provider") {
    return item.type === "provider-slash-command"
      ? (getProviderDisplayLabel(item.provider) ?? resolve(msg("Provider")))
      : resolve(msg("Provider"));
  }
  if (meta.kind === "plugin") return meta.pluginLabel ?? resolve(msg("Plugin"));
  return resolve(SKILL_SOURCE_LABEL_BY_KIND[meta.sourceKind ?? "other"]);
}

function itemBadgeLabel(item: ComposerCommandItem, resolve: MessageResolver): string | null {
  const skill = effectiveSkillOf(item);
  if (skill) {
    return (
      formatProviderSkillPluginLabel(skill) ??
      resolve(SKILL_SOURCE_LABEL_BY_KIND[resolveProviderSkillSourceKind(skill)])
    );
  }
  if (item.type === "slash-command") return "Harpia";
  if (item.type === "provider-slash-command") {
    return getProviderDisplayLabel(item.provider) ?? resolve(msg("Provider"));
  }
  return null;
}

function itemIcon(item: ComposerCommandItem): AppSymbolName | null {
  switch (item.type) {
    case "pull-request":
      return pullRequestStatus(item.pullRequest).icon;
    case "slash-command":
      return "bolt.circle";
    case "provider-slash-command":
      if (item.matchedSkill) {
        return formatProviderSkillPluginLabel(item.matchedSkill)
          ? "square.grid.2x2"
          : SKILL_SOURCE_SYMBOL_BY_KIND[resolveProviderSkillSourceKind(item.matchedSkill)];
      }
      return "terminal";
    case "skill":
      return formatProviderSkillPluginLabel(item.skill)
        ? "square.grid.2x2"
        : SKILL_SOURCE_SYMBOL_BY_KIND[resolveProviderSkillSourceKind(item.skill)];
    case "path":
    case "model":
      return null;
    case "thread":
      return "text.bubble";
    case "environment":
      return ENVIRONMENT_MACHINE_SYMBOLS[item.machine];
  }
}

function groupLabel(
  triggerKind: ComposerTriggerKind | null,
  items: ReadonlyArray<ComposerCommandItem>,
  showPathSectionHeaders: boolean,
  resolve: MessageResolver,
): string | null {
  switch (triggerKind) {
    case "pull-request":
      return resolve(msg("Pull requests"));
    case "slash-command":
      return resolve(msg("Commands"));
    case "skill":
      return resolve(msg("Skills"));
    case "path":
      if (items.every((item) => item.type === "path")) {
        return showPathSectionHeaders ? null : resolve(msg("Files"));
      }
      return resolve(msg("Mentions"));
    default:
      return null;
  }
}

function emptyText(
  triggerKind: ComposerTriggerKind | null,
  isLoading: boolean,
  resolve: MessageResolver,
): string {
  if (isLoading) {
    return triggerKind === "path" ? resolve(msg("Searching files…")) : resolve(msg("Loading…"));
  }
  switch (triggerKind) {
    case "pull-request":
      return resolve(msg("No matching pull requests."));
    case "path":
      return resolve(msg("No matching mentions."));
    case "skill":
      return resolve(msg("No skills found."));
    case "slash-command":
      return resolve(msg("No matching commands."));
    default:
      return resolve(msg("No results."));
  }
}

const CommandRow = memo(function CommandRow(props: {
  readonly item: ComposerCommandItem;
  readonly onPress: () => void;
  readonly isLast: boolean;
  readonly isSlashSkill: boolean;
}) {
  const m = useMessages();
  const iconName = itemIcon(props.item);
  const badgeLabel = itemBadgeLabel(props.item, m);

  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="flex-row items-center gap-2.5 border-border px-3.5 py-2.5 active:opacity-60"
      style={{ borderBottomWidth: props.isLast ? 0 : StyleSheet.hairlineWidth }}
    >
      {props.item.type === "path" ? (
        <PierreEntryIcon path={props.item.path} kind={props.item.kind} size={16} />
      ) : props.item.type === "model" ? (
        <ProviderIcon
          iconUrl={props.item.option.providerIconUrl}
          provider={props.item.option.providerDriver}
          size={16}
        />
      ) : iconName ? (
        <SymbolView
          name={iconName}
          size={14}
          tintColorClassName={
            props.item.type === "pull-request"
              ? pullRequestStatus(props.item.pullRequest).tint
              : "accent-icon-subtle"
          }
          type="monochrome"
        />
      ) : null}
      <Text
        className={cn(
          "shrink-0 text-base font-harpia-medium text-foreground",
          (props.item.type === "thread" || badgeLabel !== null) && "max-w-[52%]",
        )}
        numberOfLines={1}
      >
        {props.isSlashSkill && props.item.type === "skill" ? (
          <>
            <Text className="text-foreground-muted">skill:</Text>
            {formatProviderSkillDisplayName(props.item.skill)}
          </>
        ) : (
          props.item.label
        )}
      </Text>
      {badgeLabel ? (
        <View className="max-w-[38%] shrink-0 rounded-md bg-surface-muted px-1.5 py-0.5">
          <Text className="text-3xs font-harpia-medium text-foreground-muted" numberOfLines={1}>
            {badgeLabel}
          </Text>
        </View>
      ) : null}
      {props.item.description ? (
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {props.item.description}
        </Text>
      ) : null}
    </Pressable>
  );
});

export const ComposerCommandPopover = memo(function ComposerCommandPopover(
  props: ComposerCommandPopoverProps,
) {
  const m = useMessages();
  const showPathSectionHeaders =
    props.triggerKind === "path" && hasContiguousPathSections(props.items);
  const showSlashSectionHeaders =
    props.isQueryEmpty === true &&
    (props.triggerKind === "slash-command" || props.triggerKind === "skill");
  const label = showSlashSectionHeaders
    ? null
    : groupLabel(props.triggerKind, props.items, showPathSectionHeaders, m);

  return (
    <PopoverSurface>
      {label ? (
        <View className="px-3.5 pt-2.5 pb-1">
          <Text className="text-3xs font-harpia-bold tracking-[0.8px] uppercase text-foreground-muted">
            {label}
          </Text>
        </View>
      ) : null}
      {props.items.length > 0 ? (
        <ScrollView
          className="max-h-[180px]"
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
        >
          {props.items.map((item, index) => {
            const previousItem = props.items[index - 1];
            const pathSectionLabel =
              showPathSectionHeaders &&
              item.type === "path" &&
              !(previousItem?.type === "path" && previousItem.kind === item.kind)
                ? item.kind === "directory"
                  ? m(msg("Directories"))
                  : m(msg("Files"))
                : null;
            const currentSlashSection = showSlashSectionHeaders ? classifySlashSection(item) : null;
            const previousSlashSection =
              showSlashSectionHeaders && previousItem ? classifySlashSection(previousItem) : null;
            const slashHeader =
              currentSlashSection && currentSlashSection.key !== previousSlashSection?.key
                ? slashSectionTitle(currentSlashSection, item, m)
                : null;
            const sectionLabel = pathSectionLabel ?? slashHeader;
            return (
              <Fragment key={item.id}>
                {sectionLabel ? (
                  <View className="px-3.5 pt-2.5 pb-1">
                    <Text className="text-3xs font-harpia-bold tracking-[0.8px] uppercase text-foreground-muted">
                      {sectionLabel}
                    </Text>
                  </View>
                ) : null}
                <CommandRow
                  item={item}
                  onPress={() => props.onSelect(item)}
                  isLast={index === props.items.length - 1}
                  isSlashSkill={props.triggerKind === "slash-command" && item.type === "skill"}
                />
              </Fragment>
            );
          })}
        </ScrollView>
      ) : (
        <View className="px-3.5 py-2.5">
          <Text className="text-xs text-foreground-tertiary">
            {props.error ?? emptyText(props.triggerKind, props.isLoading, m)}
          </Text>
        </View>
      )}
    </PopoverSurface>
  );
});
