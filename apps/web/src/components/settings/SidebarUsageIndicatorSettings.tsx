import { useAtomValue } from "@effect/atom-react";
import { ProviderDriverKind } from "@harpia/contracts";
import type { SidebarUsageIndicatorMode } from "@harpia/contracts/settings";
import { collectLimitAccounts } from "@harpia/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BarChart3Icon, ChevronRightIcon, CircleDotIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SidebarUsageIndicatorSurface } from "../sidebar/SidebarUsageIndicator";
import {
  buildSidebarUnavailableUsageProviders,
  buildSidebarUsageItemsFromAccounts,
  nextPinnedUsageIds,
  type SidebarUsageProviderItem,
} from "../sidebar/SidebarUsageIndicator.logic";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function buildPreviewFallbackItems(
  window5hLabel: string,
  weeklyLabel: string,
): readonly SidebarUsageProviderItem[] {
  return [
    {
      id: "preview:claude",
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude Code",
      shortName: "Claude",
      color: "#d97757",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: window5hLabel,
          shortLabel: "5h",
          remaining: 68,
          timeLeft: 62,
          compactReset: "3h",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: weeklyLabel,
          shortLabel: "7d",
          remaining: 74,
          timeLeft: 58,
          compactReset: "2d",
        },
      ],
    },
    {
      id: "preview:codex",
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      shortName: "Codex",
      color: "var(--contrast-foreground)",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: window5hLabel,
          shortLabel: "5h",
          remaining: 84,
          timeLeft: 70,
          compactReset: "3h",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: weeklyLabel,
          shortLabel: "7d",
          remaining: 61,
          timeLeft: 58,
          compactReset: "5d",
        },
      ],
    },
    {
      id: "preview:antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      shortName: "AGY",
      color: "#8c7bd1",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: window5hLabel,
          shortLabel: "5h",
          remaining: 42,
          timeLeft: 55,
          compactReset: "2h",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: weeklyLabel,
          shortLabel: "7d",
          remaining: 88,
          timeLeft: 58,
          compactReset: "6d",
        },
      ],
    },
  ];
}

function SidebarUsageIndicatorSettingsPreview({
  mode,
  pinnedIds,
  showUsed,
  onModeChange,
  onMetricChange,
}: {
  readonly mode: SidebarUsageIndicatorMode;
  readonly pinnedIds: readonly string[];
  readonly showUsed: boolean;
  readonly onModeChange: (nextMode: SidebarUsageIndicatorMode) => void;
  readonly onMetricChange: (nextShowUsed: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const nowMinute = useNowMinute();

  const accounts = collectLimitAccounts(presentations);
  const now = Date.parse(`${nowMinute}:00.000Z`);
  const liveItems = buildSidebarUsageItemsFromAccounts(accounts, now, gt`now`, messages);
  const unavailableItems = buildSidebarUnavailableUsageProviders(
    presentations,
    liveItems,
    messages,
  );
  const usingSampleData = liveItems.length === 0;
  const [samplePinnedIds, setSamplePinnedIds] = useState<readonly string[]>([
    "preview:claude",
    "preview:codex",
  ]);
  const previewItems = usingSampleData
    ? buildPreviewFallbackItems(gt`5h window`, gt`Weekly`)
    : liveItems;
  const activePinnedIds = usingSampleData ? samplePinnedIds : pinnedIds;
  const availableIds = previewItems.map((item) => item.id);

  return (
    <>
      <SidebarUsageIndicatorSurface
        items={previewItems}
        unavailableItems={usingSampleData ? [] : unavailableItems}
        pinnedIds={activePinnedIds}
        mode={mode}
        showUsed={showUsed}
        onModeChange={onModeChange}
        onToggleShowUsed={() => onMetricChange(!showUsed)}
        onTogglePin={(providerId) => {
          if (usingSampleData) {
            setSamplePinnedIds((current) => nextPinnedUsageIds(current, providerId, availableIds));
            return;
          }
          void updateClientSettings({
            sidebarUsageIndicatorPinnedIds: [
              ...nextPinnedUsageIds(pinnedIds, providerId, availableIds),
            ],
          });
        }}
        onOpenUsage={() => {
          void navigate({ to: "/usage" });
        }}
        className="px-0.5 py-1.5"
      />
      {usingSampleData ? (
        <span className="px-2 pb-1 text-center text-3xs text-sidebar-muted-foreground">
          <T>Sample preview</T>
        </span>
      ) : null}
    </>
  );
}

export function SidebarUsageIndicatorSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();

  const visible = useClientSettings((settings) => settings.sidebarUsageIndicatorVisible);
  const mode = useClientSettings((settings) => settings.sidebarUsageIndicatorMode);
  const pinnedIds = useClientSettings((settings) => settings.sidebarUsageIndicatorPinnedIds);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const PullRequestIcon = PullRequestGlyph.pullRequest;

  const handleModeChange = (nextMode: SidebarUsageIndicatorMode) => {
    void updateClientSettings({ sidebarUsageIndicatorMode: nextMode });
  };

  const handleMetricChange = (nextShowUsed: boolean) => {
    void updateClientSettings({ usageLimitsShowUsed: nextShowUsed });
  };

  return (
    <SettingsSection
      {...searchableSetting("sidebar-usage-indicator")}
      description={
        <T>
          Show active AI usage limits in the sidebar above the utility buttons. Click the widget to
          pin 1 provider (5h + Weekly) or up to 2 providers.
        </T>
      }
    >
      <div className="flex flex-col items-center gap-2.5 border-b border-border/70 bg-muted/25 px-4 py-5">
        <div
          data-app-sidebar=""
          className="w-full max-w-[17rem] rounded-xl border border-sidebar-border bg-sidebar p-2 shadow-xs"
        >
          <div className="flex items-center justify-between px-2 py-1 text-xs font-medium text-sidebar-muted-foreground">
            <span>
              <T>Settled</T>
            </span>
            <span className="inline-flex items-center gap-1 tabular-nums">
              14
              <ChevronRightIcon className="size-3" aria-hidden />
            </span>
          </div>

          <div className="flex min-h-24 flex-col justify-center">
            {visible ? (
              <SidebarUsageIndicatorSettingsPreview
                mode={mode}
                pinnedIds={pinnedIds}
                showUsed={showUsed}
                onModeChange={handleModeChange}
                onMetricChange={handleMetricChange}
              />
            ) : (
              <div className="my-1.5 rounded-lg border border-dashed border-sidebar-border px-3 py-2.5 text-center text-2xs text-sidebar-muted-foreground">
                <T>Indicator hidden in sidebar</T>
              </div>
            )}
          </div>

          <div
            aria-hidden
            className="flex items-center gap-1 px-1 pt-1 text-sidebar-muted-foreground"
          >
            <span className="inline-flex size-6 items-center justify-center">
              <SettingsIcon className="size-3.5" />
            </span>
            <span className="inline-flex size-6 items-center justify-center">
              <PullRequestIcon className="size-3.5" />
            </span>
            <span className="inline-flex size-6 items-center justify-center">
              <CircleDotIcon className="size-3.5" />
            </span>
            <span className="inline-flex size-6 items-center justify-center">
              <BarChart3Icon className="size-3.5" />
            </span>
          </div>
        </div>

        <p className="text-center text-2xs text-muted-foreground">
          {visible ? (
            <T>Click the preview above to inspect details, switch modes, or pin providers.</T>
          ) : (
            <T>Turn on the switch below to display AI usage limits in the sidebar.</T>
          )}
        </p>
      </div>

      <SettingsRow
        devicePreference
        title={gt`Show in sidebar`}
        description={gt`Display the AI usage indicator between Settled and the bottom buttons.`}
        control={
          <Switch
            checked={visible}
            onCheckedChange={(checked) => {
              void updateClientSettings({ sidebarUsageIndicatorVisible: Boolean(checked) });
            }}
            aria-label={gt`Show AI usage indicator in sidebar`}
          />
        }
      />

      <SettingsRow
        devicePreference
        title={gt`Display mode`}
        description={gt`Simple shows a compact strip; Complete adds pace ticks and reset timers.`}
        className={cn(!visible && "opacity-50")}
        control={
          <ToggleGroup
            disabled={!visible}
            aria-label={gt`Display mode`}
            value={[mode]}
            onValueChange={(next) => {
              const selected = next[0];
              if (selected === "simple" || selected === "complete") {
                handleModeChange(selected);
              }
            }}
            size="xs"
            variant="outline"
          >
            <Toggle value="simple">
              {gt({ context: "compact usage indicator display mode" })`Simple`}
            </Toggle>
            <Toggle value="complete">
              {gt({ context: "full usage indicator display mode" })`Complete`}
            </Toggle>
          </ToggleGroup>
        }
      />

      <SettingsRow
        devicePreference
        title={gt`Percentage display`}
        description={gt`Show how much allowance remains or how much has been used.`}
        className={cn(!visible && "opacity-50")}
        control={
          <ToggleGroup
            disabled={!visible}
            aria-label={gt`Percentage display`}
            value={[showUsed ? "used" : "remaining"]}
            onValueChange={(next) => {
              const selected = next[0];
              if (selected === "used" || selected === "remaining") {
                handleMetricChange(selected === "used");
              }
            }}
            size="xs"
            variant="outline"
          >
            <Toggle value="remaining">
              <T>Remaining %</T>
            </Toggle>
            <Toggle value="used">
              <T>Used %</T>
            </Toggle>
          </ToggleGroup>
        }
      />
    </SettingsSection>
  );
}
