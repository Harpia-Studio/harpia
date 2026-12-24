import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_PATH_SEARCH_LIMIT_MOBILE,
  COMPOSER_PATH_SEARCH_ORDERING,
  type ComposerEnvironmentCandidate,
  dedupeComposerProjectItems,
  hasContiguousPathSections,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
} from "@harpia/client-runtime/composerThreadItems";
import { offersLinkedEnvironments } from "@harpia/client-runtime/link-request";
import { pullRequestComposerContext } from "@harpia/client-runtime/pull-request-agent-tasks";
import { threadPullRequestKeyOf } from "@harpia/client-runtime/thread-pull-requests";
import {
  formatComposerModelMention,
  rankComposerModelMentions,
} from "@harpia/client-runtime/composer-model-mentions";
import {
  classifySkillForSlashMenuSection,
  dedupeProviderSkillsByName,
  dedupeSlashMenuItems,
  findSkillForProviderSlashCommand,
  formatProviderSkillPluginLabel,
  getProviderDisplayLabel,
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
  isProviderSkillUserInvocable,
  orderSlashMenuItemsForBrowsing,
  providerSkillSearchText,
  type ProviderSkillSourceKind,
  resolveProviderSkillSourceKind,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
  scoreProviderSkillQuery,
  type SlashMenuSectionMeta,
} from "@harpia/client-runtime/providerSkills";
import {
  AuthFilesystemReadScope,
  type ComposerContextRecord,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectId,
  type ProjectSearchEntriesResult,
  type ProviderDriverKind,
  type PullRequestContextMetadata,
  type PullRequestListResult,
  resolveEnvironmentMachineKind,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ThreadPullRequestLink,
} from "@harpia/contracts";
import {
  composerPullRequestsFromLinks,
  filterComposerPullRequestMatches,
  withLinkedComposerPullRequestsFirst,
} from "@harpia/shared/composerPullRequestMatches";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@harpia/shared/composerContextReferences";
import {
  type ComposerTrigger,
  type ComposerTriggerKind,
  serializeComposerFileLink,
} from "@harpia/shared/composerTrigger";
import { sanitizeComposerContextLabel } from "@harpia/shared/composerContextReferences";
import { formatProviderSkillDisplayName } from "@harpia/shared/inlineSkills";
import { insertRankedSearchResult, normalizeSearchQuery } from "@harpia/shared/searchRanking";
import { USAGE_LIMITS_COMMAND } from "@harpia/shared/usageLimits";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { memo, useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { LiquidGlassView } from "nitro-ui-glass";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { openModelPicker, useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import type { ModelOption } from "../modelPicker/modelOptions.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { pullRequestStatus, toneColor } from "../pull-requests/pullRequestPresentation.ts";
import { MACHINE_SYMBOLS } from "../settings/EnvironmentRows.tsx";
import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { randomUUID } from "../../platform/native.ts";
import { addComposerDraftRecord, setFreshSessionPending } from "../../state/composerDrafts.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { pullRequests } from "../../state/forge.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { providerWorkspaceSnapshotRefresh } from "../../state/providerWorkspace.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads.ts";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { useComposerLocalCommands } from "./composerLocalCommands.ts";

// apps/mobile's useComposerPathSearch.
const PATH_SEARCH_DEBOUNCE_MS = 200;
const PULL_REQUEST_SEARCH_DEBOUNCE_MS = 180;
const MAX_LIST_HEIGHT = 180;

type CommandItem =
  | {
      readonly id: string;
      readonly type: "model-picker";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      /** Harpia's own commands, which the composer runs rather than sends. */
      readonly type: "command";
      readonly command: "side" | "btw" | "clear" | "usage";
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
      readonly type: "path";
      readonly path: string;
      readonly kind: "file" | "directory";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "model";
      readonly option: ModelOption;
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
      readonly type: "pull-request";
      readonly pullRequest: PullRequestContextMetadata;
      readonly label: string;
      readonly description: string;
    };

/** Replaces the trigger's range of the draft with `replacement`. */
export type ComposerMenuEdit = (trigger: ComposerTrigger, replacement: string) => void;

const IDLE_REFRESH = Atom.make<unknown>(null);
const NO_PROJECT = Atom.make(null);
const NO_WORKTREE = Atom.make<string | null>(null);
const NO_ENTRIES = Atom.make(AsyncResult.initial<ProjectSearchEntriesResult, never>(false));
const NO_PULL_REQUESTS = Atom.make(AsyncResult.initial<PullRequestListResult, never>(false));
const NO_SHELLS = Atom.make([]);
const NO_PROJECTS = Atom.make([]);
const NO_PRESENTATIONS = Atom.make(new Map());
const NO_PEER_LINK_NAMES = Atom.make(
  AsyncResult.initial<{
    readonly links: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
    }>;
  }>(),
);

/** apps/mobile's composerSlashSkillSearch: lower is better, null when the skill does not match. */
function scoreSlashSkillQuery(skill: ServerProviderSkill, query: string): number | null {
  if (!skill.enabled) return null;
  const normalizedQuery = providerSkillSearchText(query);
  const skillQuery =
    normalizedQuery === "skill"
      ? ""
      : normalizedQuery.startsWith("skill:")
        ? normalizedQuery.slice("skill:".length)
        : normalizedQuery;
  if (!skillQuery) return 0;
  return scoreProviderSkillQuery(skill, skillQuery);
}

function skillItem(skill: ServerProviderSkill, label: string): CommandItem {
  return {
    id: `skill:${skill.name}`,
    type: "skill",
    skill,
    label,
    description: skill.shortDescription ?? skill.description ?? "",
  };
}

type LocalCommands = ReturnType<typeof useComposerLocalCommands>;

const PULL_REQUEST_STATE_LABELS = {
  open: msg({ context: "pull request state" })`open`,
  closed: msg({ context: "pull request state" })`closed`,
  merged: msg({ context: "pull request state" })`merged`,
} as const;

/** `/`: apps/mobile's Harpia and provider commands, then skills. */
function slashItems(input: {
  readonly trigger: ComposerTrigger;
  readonly atPromptStart: boolean;
  readonly provider: ServerProvider | null;
  readonly cwd: string | null;
  readonly hasThread: boolean;
  readonly local: LocalCommands;
  readonly resolve: MessageResolver;
}): CommandItem[] {
  const { resolve } = input;
  const query = input.trigger.query.toLowerCase();
  const items: CommandItem[] = "model".includes(query)
    ? [
        {
          id: "cmd:model",
          type: "model-picker",
          label: "/model",
          description: resolve(msg("Switch model")),
        },
      ]
    : [];
  const skills = input.provider ? resolveProviderSkillsForCwd(input.provider, input.cwd) : [];
  const visibleSkills = getProviderSkillsForSlashMenu(skills, true);
  const local = (command: "side" | "btw" | "clear" | "usage", description: string) => {
    if (command.includes(query)) {
      items.push({
        id: `cmd:${command}`,
        type: "command",
        command,
        label: `/${command}`,
        description,
      });
    }
  };
  // Providers expand commands only at the start of a message, and Harpia's own run only there too.
  if (input.atPromptStart && input.local.sideChatUnavailableReason === null) {
    local("side", resolve(msg("Ask a side question in a new side chat")));
    local("btw", resolve(msg("Same as /side")));
  }
  if (input.atPromptStart && input.local.offersFreshSession) {
    local("clear", resolve(msg("Start a fresh session")));
  }
  if (input.atPromptStart && input.provider) {
    const commands = getProviderSlashCommandsForSlashMenu(
      resolveProviderSlashCommandsForCwd(input.provider, input.cwd),
      visibleSkills,
      input.provider.driver,
    );
    for (const command of commands) {
      const matchedSkill = findSkillForProviderSlashCommand(command.name, visibleSkills);
      const matchesCommand = command.name.toLowerCase().includes(query);
      const matchesSkill =
        matchedSkill !== undefined && scoreSlashSkillQuery(matchedSkill, query) !== null;
      if (!matchesCommand && !matchesSkill) continue;
      if (command.name === "clear" && input.local.offersFreshSession) continue;
      // Opens the Usage tab; sent as text, the provider would not know it.
      if (command.name === USAGE_LIMITS_COMMAND.name) {
        if (input.local.offersUsageLimits) local("usage", command.description ?? "");
        continue;
      }
      if (command.name === "compact" && !input.local.hasCompactableConversation) continue;
      if (!input.hasThread && input.provider.driver === "codex" && command.name === "feedback") {
        continue;
      }
      items.push({
        id: `pcmd:${command.name}`,
        type: "provider-slash-command",
        provider: input.provider.driver,
        command,
        ...(matchedSkill ? { matchedSkill } : {}),
        label: `/${command.name}`,
        description: command.description ?? "",
      });
    }
  }
  const ranked = visibleSkills
    .flatMap((skill) => {
      const score = scoreSlashSkillQuery(skill, query);
      return score === null ? [] : [{ skill, score }];
    })
    .sort((left, right) => left.score - right.score)
    .map(({ skill }) => skillItem(skill, `skill:${skill.name}`));
  const deduped = dedupeSlashMenuItems([...items, ...ranked]);
  if (query.trim().length === 0) {
    return orderSlashMenuItemsForBrowsing(deduped, (item) => {
      if (item.type === "model-picker" || item.type === "command") {
        return { section: { key: "harpia", kind: "harpia" }, sortName: item.label };
      }
      if (item.type === "provider-slash-command") {
        if (item.matchedSkill) {
          return {
            section: classifySkillForSlashMenuSection(item.matchedSkill),
            sortName: item.command.name.toLowerCase(),
          };
        }
        return {
          section: { key: `provider:${item.provider ?? "provider"}`, kind: "provider" },
          sortName: item.command.name.toLowerCase(),
        };
      }
      if (item.type === "skill") {
        return {
          section: classifySkillForSlashMenuSection(item.skill),
          sortName: (item.skill.displayName ?? item.skill.name).toLowerCase(),
        };
      }
      return { section: { key: "other", kind: "provider" }, sortName: item.label };
    });
  }
  return deduped
    .map((item, index) => {
      const score =
        item.type === "skill"
          ? (scoreSlashSkillQuery(item.skill, query) ?? Number.MAX_SAFE_INTEGER)
          : item.type === "provider-slash-command" && item.matchedSkill
            ? (scoreSlashSkillQuery(item.matchedSkill, query) ?? Number.MAX_SAFE_INTEGER)
            : item.type === "model-picker" ||
                item.type === "command" ||
                item.type === "provider-slash-command"
              ? item.label.slice(1).toLowerCase() === query
                ? 0
                : item.label.slice(1).toLowerCase().startsWith(query)
                  ? 2
                  : 6
              : Number.MAX_SAFE_INTEGER;
      return { item, score, index };
    })
    .sort((left, right) => left.score - right.score || left.index - right.index)
    .map((entry) => entry.item);
}

/** `$`: apps/mobile's skill ranking, 20 at most. */
function skillItems(trigger: ComposerTrigger, provider: ServerProvider | null, cwd: string | null) {
  const skills = dedupeProviderSkillsByName(
    (provider ? resolveProviderSkillsForCwd(provider, cwd) : []).filter(
      isProviderSkillUserInvocable,
    ),
  );
  const query = providerSkillSearchText(
    normalizeSearchQuery(trigger.query, { trimLeadingPattern: /^\p{Sc}+/u }),
  );
  if (!query) {
    const ordered = orderSlashMenuItemsForBrowsing(skills, (skill) => ({
      section: classifySkillForSlashMenuSection(skill),
      sortName: (skill.displayName ?? skill.name).toLowerCase(),
    }));
    return ordered.slice(0, 40).map((skill) => skillItem(skill, skill.displayName ?? skill.name));
  }
  const ranked: Array<{ item: ServerProviderSkill; score: number; tieBreaker: string }> = [];
  for (const skill of skills) {
    const score = scoreProviderSkillQuery(skill, query);
    if (score !== null) {
      const displayLabel = providerSkillSearchText(skill.displayName ?? skill.name);
      insertRankedSearchResult(
        ranked,
        {
          item: skill,
          score,
          tieBreaker: `${displayLabel}\u0000${skill.name}`,
        },
        20,
      );
    }
  }
  return ranked.map(({ item }) => skillItem(item, item.displayName ?? item.name));
}

/** `@` models: any ready provider's, as apps/mobile mentions them. */
function modelItems(
  options: ReadonlyArray<ModelOption>,
  providers: ReadonlyArray<ServerProvider>,
  query: string,
): CommandItem[] {
  const ready = new Set(
    providers
      .filter(
        (provider) =>
          provider.installed &&
          provider.status === "ready" &&
          provider.auth.status !== "unauthenticated" &&
          provider.availability !== "unavailable",
      )
      .map((provider) => provider.instanceId),
  );
  return rankComposerModelMentions(
    options.filter((option) => ready.has(option.selection.instanceId) && !option.isLegacy),
    query,
    (option) => ({
      name: option.label,
      slug: option.selection.model,
      driverKind: option.driver,
      providerDisplayName: option.providerLabel,
    }),
  ).map((option) => ({
    id: `model:${option.key}`,
    type: "model",
    option,
    label: option.label,
    description: option.providerLabel,
  }));
}

function replacementFor(item: CommandItem): string {
  switch (item.type) {
    case "command":
      return item.command === "side" || item.command === "btw" ? `/${item.command} ` : "";
    case "thread":
    case "environment":
    case "pull-request":
      return "";
    case "path":
      return `${serializeComposerFileLink(item.path)} `;
    case "skill":
      return `$${item.skill.name} `;
    case "provider-slash-command":
      return `/${item.command.name} `;
    case "model":
      return `${formatComposerModelMention(item.option.selection.instanceId, item.option.selection.model)} `;
    case "model-picker":
      return "";
  }
}

/** The project's files matching an `@` query, debounced and only where the session reads files. */
function usePathSearch(environmentId: EnvironmentId, cwd: string | null, query: string | null) {
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const target = cwd === null || query === null ? null : `${cwd}\u0000${query.trim()}`;
  const [settled, setSettled] = useState(target);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(target), PATH_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [target]);
  const [settledCwd, settledQuery] = settled?.split("\u0000") ?? [];
  const result = useAtomValue(
    canReadFiles && settledCwd !== undefined && settledQuery !== undefined
      ? projectEnvironment.searchEntries({
          environmentId,
          input: {
            cwd: settledCwd,
            query: settledQuery.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""),
            limit: COMPOSER_PATH_SEARCH_LIMIT_MOBILE,
            ordering: COMPOSER_PATH_SEARCH_ORDERING,
          },
        })
      : NO_ENTRIES,
  );
  const sameCheckout = settledCwd === cwd;
  return sameCheckout ? (AsyncResult.getOrElse(result, () => null)?.entries ?? []) : [];
}

/**
 * apps/mobile's useComposerPullRequestSearch for `#`: the thread's linked pull requests first, then
 * the project's from its host, by number or by words of their title and branches.
 */
function usePullRequestSearch(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly repository: string | null;
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
  readonly query: string | null;
}) {
  const [settled, setSettled] = useState(input.query);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(input.query), PULL_REQUEST_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input.query]);
  const ready =
    settled === input.query &&
    settled !== null &&
    input.projectId !== null &&
    input.repository !== null;
  const numeric = settled !== null && /^\d*$/.test(settled);
  const result = useAtomValue(
    ready
      ? pullRequests.list({
          environmentId: input.environmentId,
          input: {
            projectId: input.projectId!,
            state: "all",
            limit: 200,
            ...(!numeric && settled ? { query: settled.slice(0, 200) } : {}),
          },
        })
      : NO_PULL_REQUESTS,
  );
  if (input.query === null || input.projectId === null || input.repository === null) {
    return { entries: [], pending: false };
  }
  const repository = input.repository.toLowerCase();
  const linked = composerPullRequestsFromLinks(input.links, input.projectId);
  const listed = ready ? (AsyncResult.getOrElse(result, () => null)?.entries ?? []) : [];
  const pending = !ready || AsyncResult.isInitial(result) || result.waiting;
  if (/^\d*$/.test(input.query)) {
    return {
      entries: filterComposerPullRequestMatches({
        keyOf: threadPullRequestKeyOf,
        entries: listed,
        linked,
        projectId: input.projectId,
        repository: input.repository,
        query: input.query,
        limit: 20,
      }),
      pending,
    };
  }
  const words = input.query.toLowerCase().split(/\s+/).filter(Boolean);
  const unique = new Map<string, (typeof listed)[number]>();
  for (const entry of listed) {
    if (
      entry.projectId === input.projectId &&
      entry.repository.toLowerCase() === repository &&
      words.every((word) =>
        `${entry.title} ${entry.headBranch} ${entry.baseBranch}`.toLowerCase().includes(word),
      )
    ) {
      const key = threadPullRequestKeyOf(entry);
      if (!unique.has(key)) unique.set(key, entry);
    }
  }
  return {
    entries: withLinkedComposerPullRequestsFirst({
      keyOf: threadPullRequestKeyOf,
      matches: [...unique.values()].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      ),
      linked,
      query: input.query,
      limit: 20,
    }),
    pending,
  };
}

const SKILL_SOURCE_SYMBOL: Record<ProviderSkillSourceKind, string> = {
  app: "square.grid.2x2",
  repo: "folder",
  project: "folder",
  personal: "person.crop.circle",
  system: "gearshape",
  other: "cube",
};

const SKILL_SOURCE_LABEL: Record<ProviderSkillSourceKind, string> = {
  app: msg("App Skill"),
  repo: msg("Repo Skill"),
  project: msg("Project Skill"),
  personal: msg("Personal Skill"),
  system: msg("System Skill"),
  other: msg("Provider Skill"),
};

function effectiveSkillOf(item: CommandItem): ServerProviderSkill | null {
  if (item.type === "skill") return item.skill;
  if (item.type === "provider-slash-command") return item.matchedSkill ?? null;
  return null;
}

function classifySlashSection(item: CommandItem): SlashMenuSectionMeta | null {
  if (item.type === "model-picker" || item.type === "command") {
    return { key: "harpia", kind: "harpia" };
  }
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
  item: CommandItem,
  resolve: MessageResolver,
): string {
  if (meta.kind === "harpia") return "Harpia";
  if (meta.kind === "provider") {
    return item.type === "provider-slash-command"
      ? (getProviderDisplayLabel(item.provider) ?? resolve(msg("Provider")))
      : resolve(msg("Provider"));
  }
  if (meta.kind === "plugin") return meta.pluginLabel ?? resolve(msg("Plugin"));
  return resolve(SKILL_SOURCE_LABEL[meta.sourceKind ?? "other"]);
}

function itemBadgeLabel(item: CommandItem, resolve: MessageResolver): string | null {
  const skill = effectiveSkillOf(item);
  if (skill) {
    return (
      formatProviderSkillPluginLabel(skill) ??
      resolve(SKILL_SOURCE_LABEL[resolveProviderSkillSourceKind(skill)])
    );
  }
  if (item.type === "model-picker" || item.type === "command") return "Harpia";
  if (item.type === "provider-slash-command") {
    return getProviderDisplayLabel(item.provider) ?? resolve(msg("Provider"));
  }
  return null;
}

function ItemIcon(props: { readonly item: CommandItem; readonly theme: Theme }) {
  const { item, theme } = props;
  if (item.type === "model") return <ProviderIcon driver={item.option.driver} size={16} />;
  if (item.type === "pull-request") {
    const status = pullRequestStatus(item.pullRequest);
    return <Icon name={status.icon} size={14} color={toneColor(theme, status.tone)} />;
  }
  if (item.type === "thread") return <Icon name="text.bubble" size={14} color={theme.iconSubtle} />;
  if (item.type === "environment") {
    return <Icon name={MACHINE_SYMBOLS[item.machine]} size={14} color={theme.iconSubtle} />;
  }
  const skill = effectiveSkillOf(item);
  const name =
    item.type === "path"
      ? item.kind === "directory"
        ? "folder"
        : fileIconName(item.path)
      : skill
        ? formatProviderSkillPluginLabel(skill)
          ? "square.grid.2x2"
          : SKILL_SOURCE_SYMBOL[resolveProviderSkillSourceKind(skill)]
        : item.type === "model-picker" || item.type === "command"
          ? "bolt.circle"
          : "terminal";
  return <Icon name={name} size={item.type === "path" ? 16 : 14} color={theme.iconSubtle} />;
}

function groupLabel(
  kind: ComposerTriggerKind,
  items: ReadonlyArray<CommandItem>,
  showPathSectionHeaders: boolean,
  resolve: MessageResolver,
): string | null {
  switch (kind) {
    case "slash-command":
      return resolve(msg("Commands"));
    case "skill":
      return resolve(msg("Skills"));
    case "path":
      if (items.every((item) => item.type === "path")) {
        return showPathSectionHeaders ? null : resolve(msg("Files"));
      }
      return resolve(msg("Mentions"));
    case "pull-request":
      return resolve(msg("Pull requests"));
  }
}

function Row(props: {
  readonly item: CommandItem;
  readonly slashSkill: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const badgeLabel = itemBadgeLabel(item, m);
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <ItemIcon item={item} theme={theme} />
      {props.slashSkill && item.type === "skill" ? (
        <View layout={{ flexDirection: "row", flexShrink: 0 }}>
          <Text
            fontSize={16}
            fontWeight="medium"
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
          >
            skill:
          </Text>
          <Text
            fontSize={16}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {formatProviderSkillDisplayName(item.skill)}
          </Text>
        </View>
      ) : (
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          layout={{ flexShrink: item.type === "thread" ? 1 : 0 }}
        >
          {item.label}
        </Text>
      )}
      {badgeLabel === null ? null : (
        <Text
          fontSize={11}
          fontWeight="medium"
          color={theme.muted}
          numberOfLines={1}
          iosRenderer="label"
          ellipsizeMode="tail"
          layout={{ flexShrink: 1, maxWidth: 140 }}
        >
          {badgeLabel}
        </Text>
      )}
      {item.description === "" ? null : (
        <Text
          fontSize={13}
          color={theme.muted}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {item.description}
        </Text>
      )}
    </Pressable>
  );
}

function MenuPopover(props: {
  readonly threadRef: ScopedThreadRef;
  readonly draftKey: string;
  readonly trigger: ComposerTrigger;
  readonly atPromptStart: boolean;
  readonly provider: ServerProvider | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly options: ReadonlyArray<ModelOption>;
  readonly cwd: string | null;
  readonly hasThread: boolean;
  readonly local: LocalCommands;
  readonly mentionsEnvironments: boolean;
  readonly projectId: ProjectId | null;
  readonly repository: string | null;
  readonly onEdit: ComposerMenuEdit;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { trigger } = props;
  const environmentId = props.threadRef.environmentId;
  const pathEntries = usePathSearch(
    environmentId,
    trigger.kind === "path" ? props.cwd : null,
    trigger.kind === "path" ? trigger.query : null,
  );
  const threadShell = useAtomValue(
    trigger.kind === "pull-request"
      ? environmentThreadShells.threadShellAtom(props.threadRef)
      : NO_SHELL,
  );
  const pullRequestSearch = usePullRequestSearch({
    environmentId,
    projectId: props.projectId,
    repository: props.repository,
    links: threadShell?.pullRequests ?? [],
    query: trigger.kind === "pull-request" ? trigger.query : null,
  });
  // Thread mentions rank by recency as of when the menu opened.
  const [now] = useState(() => Date.now());
  const shells = useAtomValue(
    trigger.kind === "path" && trigger.query.trim() !== ""
      ? environmentThreadShells.threadShellsAtom
      : NO_SHELLS,
  );
  const projects = useAtomValue(
    trigger.kind === "path" && trigger.query.trim() !== ""
      ? environmentProjects.projectsAtom
      : NO_PROJECTS,
  );
  const presentations = useAtomValue(
    trigger.kind === "path" && props.mentionsEnvironments
      ? environmentPresentations.presentationsAtom
      : NO_PRESENTATIONS,
  );
  const environments: ComposerEnvironmentCandidate[] = [...presentations].map(
    ([candidateId, presentation]) => ({
      environmentId: candidateId,
      label: presentation.entry.target.label,
      machine: resolveEnvironmentMachineKind(presentation.serverConfig),
    }),
  );
  const peerLinkNamesResult = useAtomValue(
    trigger.kind === "path" && props.mentionsEnvironments
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : NO_PEER_LINK_NAMES,
  );
  const linkedEnvironments = new Map<EnvironmentId, string>(
    (AsyncResult.getOrElse(peerLinkNamesResult, () => null)?.links ?? []).map((link) => [
      link.environmentId,
      link.label,
    ]),
  );
  const items: CommandItem[] =
    trigger.kind === "slash-command"
      ? slashItems({
          trigger,
          atPromptStart: props.atPromptStart,
          provider: props.provider,
          cwd: props.cwd,
          hasThread: props.hasThread,
          local: props.local,
          resolve: m,
        })
      : trigger.kind === "skill"
        ? skillItems(trigger, props.provider, props.cwd)
        : trigger.kind === "pull-request"
          ? pullRequestSearch.entries.map((entry): CommandItem => ({
              id: `pr:${entry.projectId}:${threadPullRequestKeyOf(entry)}`,
              type: "pull-request",
              pullRequest: {
                number: entry.number,
                title: entry.title,
                url: entry.url,
                headBranch: entry.headBranch,
                baseBranch: entry.baseBranch,
                state: entry.state,
                isDraft: entry.isDraft,
              },
              label: `#${entry.number}`,
              description: `${entry.isDraft ? m(msg({ context: "pull request state" })`Draft`) : m(PULL_REQUEST_STATE_LABELS[entry.state])} · ${
                entry.repository.toLowerCase() === props.repository?.toLowerCase()
                  ? ""
                  : `${entry.repository} · `
              }${entry.title}`,
            }))
          : [
              ...matchComposerThreadItems(
                {
                  shells,
                  environmentId,
                  linkedEnvironments,
                  excludeThreadId: props.hasThread ? props.threadRef.threadId : null,
                  query: trigger.query,
                  now,
                },
                m,
              ),
              ...matchComposerEnvironmentItems(
                {
                  environments,
                  linkedEnvironments,
                  environmentId,
                  query: trigger.query,
                },
                m,
              ),
              ...modelItems(props.options, props.providers, trigger.query),
              ...dedupeComposerProjectItems({
                projectItems: matchComposerProjectItems({
                  projects,
                  environmentId,
                  query: trigger.query,
                }),
                workspaceDirectoryPaths: pathEntries
                  .filter((entry) => entry.kind === "directory")
                  .map((entry) => entry.path),
                cwd: props.cwd,
              }).map((item): CommandItem => ({ ...item, kind: "directory" })),
              ...pathEntries.map((entry): CommandItem => {
                const parts = entry.path.normalize("NFC").split("/");
                return {
                  id: `path:${entry.path}`,
                  type: "path",
                  path: entry.path,
                  kind: entry.kind,
                  label: parts[parts.length - 1] ?? entry.path,
                  description: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
                };
              }),
            ];
  const pullRequestNotice =
    trigger.kind !== "pull-request" || items.length > 0
      ? null
      : props.projectId === null || props.repository === null
        ? m(msg("Pull requests are unavailable for this project."))
        : pullRequestSearch.pending
          ? m(msg("Loading…"))
          : m(msg("No matching pull requests."));
  if (items.length === 0 && pullRequestNotice === null) return null;
  const showPathSectionHeaders = trigger.kind === "path" && hasContiguousPathSections(items);
  const showSlashSectionHeaders =
    trigger.query.trim().length === 0 &&
    (trigger.kind === "slash-command" || trigger.kind === "skill");
  const label = showSlashSectionHeaders
    ? null
    : (groupLabel(trigger.kind, items, showPathSectionHeaders, m)?.toLocaleUpperCase() ?? null);
  // Mentions put their chip in the text and the record it names in the draft's context.
  const attach = (record: ComposerContextRecord) => {
    if (!addComposerDraftRecord(props.draftKey, record)) {
      void showAlert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
      return;
    }
    props.onEdit(trigger, `${formatComposerContextReference(record)} `);
  };
  const select = (item: CommandItem) => {
    switch (item.type) {
      case "thread": {
        const shell = shells.find(
          (candidate) =>
            candidate.environmentId === item.thread.environmentId &&
            candidate.id === item.thread.threadId,
        );
        if (shell) attach(threadContextRecord(item.thread, shell.title));
        return;
      }
      case "environment":
        attach({
          version: 1,
          kind: "environment",
          contextId: `environment_${item.environmentId}` as ComposerContextRecord["contextId"],
          label: sanitizeComposerContextLabel(item.label, "environment"),
          environmentId: item.environmentId,
        });
        return;
      case "pull-request":
        attach(pullRequestComposerContext(item.pullRequest, randomUUID()));
        return;
      default:
        break;
    }
    props.onEdit(trigger, replacementFor(item));
    if (item.type === "model-picker") openModelPicker(props.threadRef);
    if (item.type === "command" && item.command === "clear") {
      setFreshSessionPending(props.draftKey, true);
    }
    if (item.type === "command" && item.command === "usage") openAppLink({ kind: "usage" });
  };
  return (
    <View
      style={{
        cornerRadius: 16,
        ...(Platform.OS === "android"
          ? { background: theme.glassFallback, borderWidth: 1, borderColor: theme.border }
          : {}),
      }}
      layout={{ overflow: "hidden" }}
    >
      {Platform.OS === "android" ? null : (
        <LiquidGlassView
          effect="clear"
          tintColor={theme.glassSurface}
          interactive={false}
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
      )}
      {label === null ? null : (
        <Text
          fontSize={11}
          fontWeight="bold"
          color={theme.muted}
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 4 }}
        >
          {label}
        </Text>
      )}
      {pullRequestNotice === null ? (
        <ScrollView layout={{ flex: undefined, maxHeight: MAX_LIST_HEIGHT }}>
          <ScrollViewContent>
            {items.map((item, index) => {
              const previousItem = items[index - 1];
              const pathSectionLabel =
                showPathSectionHeaders &&
                item.type === "path" &&
                !(previousItem?.type === "path" && previousItem.kind === item.kind)
                  ? (item.kind === "directory"
                      ? m(msg("Directories"))
                      : m(msg("Files"))
                    ).toLocaleUpperCase()
                  : null;
              const currentSlashSection = showSlashSectionHeaders
                ? classifySlashSection(item)
                : null;
              const previousSlashSection =
                showSlashSectionHeaders && previousItem ? classifySlashSection(previousItem) : null;
              const slashHeader =
                currentSlashSection && currentSlashSection.key !== previousSlashSection?.key
                  ? slashSectionTitle(currentSlashSection, item, m).toLocaleUpperCase()
                  : null;
              const sectionLabel = pathSectionLabel ?? slashHeader;
              return (
                <View key={item.id}>
                  {index === 0 ? null : (
                    <View layout={{ height: 0.5 }} style={{ background: theme.border }} />
                  )}
                  {sectionLabel === null ? null : (
                    <Text
                      fontSize={11}
                      fontWeight="bold"
                      color={theme.muted}
                      layout={{
                        paddingLeft: 14,
                        paddingRight: 14,
                        paddingTop: 10,
                        paddingBottom: 4,
                      }}
                    >
                      {sectionLabel}
                    </Text>
                  )}
                  <Row
                    item={item}
                    slashSkill={trigger.kind === "slash-command" && item.type === "skill"}
                    onPress={() => select(item)}
                  />
                </View>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      ) : (
        <Text
          fontSize={12}
          color={theme.tertiary}
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10 }}
        >
          {pullRequestNotice}
        </Text>
      )}
    </View>
  );
}

const NO_SHELL = Atom.make(null);

/** The project a composer's thread belongs to and the checkout its files and skills come from. */
export function useComposerWorkspace(threadRef: ScopedThreadRef, hasThread: boolean) {
  const picks = useThreadPicks(threadRef);
  const environmentId = threadRef.environmentId;
  const project = useAtomValue(
    picks.projectId
      ? environmentProjects.projectAtom({ environmentId, projectId: picks.projectId })
      : NO_PROJECT,
  );
  const worktree = useAtomValue(
    hasThread ? environmentThreadDetails.worktreePathAtom(threadRef) : NO_WORKTREE,
  );
  return { project, cwd: worktree ?? (project?.workspaceRoot || null) };
}

/**
 * apps/mobile's composer command menu: `/` commands and skills, `$` skills, `@` threads, machines,
 * models and files, `#` pull requests, in a glass popover above the composer. Mounted with the
 * composer so the provider's skills for this checkout are scanned before the first `/`; it
 * re-renders only when the trigger changes.
 */
export const ComposerCommandMenu = memo(
  function ComposerCommandMenu(props: {
    readonly threadRef: ScopedThreadRef;
    /** The composer's draft, which mention records join. */
    readonly draftKey: string;
    /** Null hides the popover. */
    readonly trigger: ComposerTrigger | null;
    /** Whether only whitespace comes before the trigger in the draft. */
    readonly atPromptStart: boolean;
    /** Whether the composer is an existing thread's rather than a new-thread draft's. */
    readonly hasThread: boolean;
    /** Must keep its identity across renders. */
    readonly onEdit: ComposerMenuEdit;
  }) {
    const picks = useThreadPicks(props.threadRef);
    const local = useComposerLocalCommands(props.threadRef, props.hasThread);
    const environmentId = props.threadRef.environmentId;
    const { project, cwd } = useComposerWorkspace(props.threadRef, props.hasThread);
    const providers = picks.config?.providers ?? [];
    const provider =
      providers.find((candidate) => candidate.instanceId === picks.selection?.instanceId) ?? null;
    useAtomValue(
      cwd && provider
        ? providerWorkspaceSnapshotRefresh({ environmentId, instanceId: provider.instanceId, cwd })
        : IDLE_REFRESH,
    );
    if (props.trigger === null) return null;
    return (
      <MenuPopover
        threadRef={props.threadRef}
        draftKey={props.draftKey}
        trigger={props.trigger}
        atPromptStart={props.atPromptStart}
        provider={provider}
        providers={providers}
        options={picks.options}
        cwd={cwd}
        hasThread={props.hasThread}
        local={local}
        mentionsEnvironments={offersLinkedEnvironments(picks.config)}
        projectId={picks.config && project ? project.id : null}
        repository={project?.repositoryIdentity?.displayName ?? null}
        onEdit={props.onEdit}
      />
    );
  },
  (previous, next) =>
    previous.trigger === next.trigger &&
    previous.atPromptStart === next.atPromptStart &&
    previous.hasThread === next.hasThread &&
    previous.onEdit === next.onEdit &&
    previous.draftKey === next.draftKey &&
    previous.threadRef.environmentId === next.threadRef.environmentId &&
    previous.threadRef.threadId === next.threadRef.threadId,
);
