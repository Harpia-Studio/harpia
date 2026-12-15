import { useAtomValue } from "@effect/atom-react";
import type { SidebarUsageIndicatorMode } from "@harpia/contracts/settings";
import { usageLimitDisplayPercent } from "@harpia/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, PinIcon } from "lucide-react";
import { memo, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { usePaceMark } from "../usage/UsageLimits";
import {
  buildSidebarUnavailableUsageProviders,
  buildSidebarUsageItems,
  nextPinnedUsageIds,
  resolvePinnedUsageItems,
  type SidebarUnavailableUsageProvider,
  type SidebarUsageProviderItem,
  type SidebarUsageWindowItem,
  usageStatusTone,
} from "./SidebarUsageIndicator.logic";

function toneTextClass(remaining: number): string {
  const tone = usageStatusTone(remaining);
  if (tone === "crit") return "text-destructive";
  if (tone === "warn") return "text-warning";
  return "text-foreground";
}

function toneBarColor(providerColor: string, remaining: number): string {
  const tone = usageStatusTone(remaining);
  if (tone === "crit") return "var(--destructive)";
  if (tone === "warn") return "var(--warning)";
  return providerColor;
}

function UsageBar({
  color,
  remaining,
  timeLeft,
  showUsed,
  showPaceTick,
}: {
  readonly color: string;
  readonly remaining: number;
  readonly timeLeft: number | null;
  readonly showUsed: boolean;
  readonly showPaceTick: boolean;
}) {
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const pacePosition =
    showPaceTick && timeLeft !== null ? usageLimitDisplayPercent(timeLeft, showUsed) : null;
  const [barRef, paceMark] = usePaceMark(pacePosition);

  return (
    <div ref={barRef} className="relative h-1.5 w-full">
      <div className="absolute inset-0" style={paceMark?.gap}>
        <div className="absolute inset-x-0 top-px bottom-px rounded-full bg-foreground/12" />
        {displayed > 0 ? (
          <div
            className="absolute top-px bottom-px left-0 rounded-full transition-[width,background-color] duration-200 ease-out motion-reduce:transition-none"
            style={{
              width: `${displayed}%`,
              backgroundColor: toneBarColor(color, remaining),
            }}
          />
        ) : null}
      </div>
      {paceMark ? (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground/85"
          style={paceMark.tick}
        />
      ) : null}
    </div>
  );
}

function ProviderGlyph({
  item,
  className,
}: {
  readonly item: Pick<SidebarUsageProviderItem, "driver" | "displayName" | "accentColor">;
  readonly className?: string;
}) {
  return (
    <ProviderInstanceIcon
      driverKind={item.driver}
      displayName={item.displayName}
      accentColor={item.accentColor}
      showBadge={false}
      size="compact"
      className={cn("size-3.5 shrink-0", className)}
      iconClassName={cn("size-3.5", className)}
    />
  );
}

function CompactTriggerBody({
  pinnedItems,
  mode,
  showUsed,
}: {
  readonly pinnedItems: readonly SidebarUsageProviderItem[];
  readonly mode: SidebarUsageIndicatorMode;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const single = pinnedItems.length === 1 ? (pinnedItems[0] ?? null) : null;

  if (mode === "simple") {
    if (single) {
      const windows = single.windows.slice(0, 2);
      return (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-sidebar-foreground">
              <ProviderGlyph item={single} />
              <span className="truncate">{single.displayName}</span>
            </span>
            <span className="shrink-0 text-3xs opacity-80">
              {showUsed
                ? gt({ context: "consumed usage percentage" })`used`
                : gt({ context: "remaining usage percentage" })`left`}
            </span>
          </div>
          <div className={cn("grid gap-3", windows.length > 1 ? "grid-cols-2" : "grid-cols-1")}>
            {windows.map((window) => {
              const displayed = usageLimitDisplayPercent(window.remaining, showUsed);
              return (
                <div key={window.id} className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center justify-between gap-1.5 text-2xs">
                    <span className="truncate font-medium text-muted-foreground">
                      {window.shortLabel === "7d" ? gt`Weekly` : window.shortLabel}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 font-semibold tabular-nums",
                        toneTextClass(window.remaining),
                      )}
                    >
                      {displayed}%
                    </span>
                  </div>
                  <UsageBar
                    color={single.color}
                    remaining={window.remaining}
                    timeLeft={window.timeLeft}
                    showUsed={showUsed}
                    showPaceTick={false}
                  />
                </div>
              );
            })}
          </div>
        </div>
      );
    }

    return (
      <div
        className={cn(
          "grid items-center gap-3",
          pinnedItems.length > 1 ? "grid-cols-2" : "grid-cols-1",
        )}
      >
        {pinnedItems.map((item) => {
          const primary = item.windows[0];
          if (!primary) return null;
          const displayed = usageLimitDisplayPercent(primary.remaining, showUsed);
          return (
            <div key={item.id} className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center justify-between gap-1.5 text-2xs">
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground">
                  <ProviderGlyph item={item} />
                  <span className="truncate">{item.shortName}</span>
                </span>
                <span
                  className={cn(
                    "shrink-0 font-semibold tabular-nums",
                    toneTextClass(primary.remaining),
                  )}
                >
                  {displayed}%
                </span>
              </div>
              <UsageBar
                color={item.color}
                remaining={primary.remaining}
                timeLeft={primary.timeLeft}
                showUsed={showUsed}
                showPaceTick={false}
              />
            </div>
          );
        })}
      </div>
    );
  }

  const rows: ReadonlyArray<{
    readonly key: string;
    readonly item: SidebarUsageProviderItem;
    readonly label: string;
    readonly window: SidebarUsageWindowItem;
    readonly showIcon: boolean;
  }> = single
    ? single.windows.slice(0, 2).map((window) => ({
        key: `${single.id}:${window.id}`,
        item: single,
        label: window.shortLabel === "7d" ? gt`Weekly` : window.label,
        window,
        showIcon: false,
      }))
    : pinnedItems.flatMap((item) => {
        const primary = item.windows[0];
        if (!primary) return [];
        return [
          {
            key: item.id,
            item,
            label: item.displayName,
            window: primary,
            showIcon: true,
          },
        ];
      });

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          {single ? <ProviderGlyph item={single} className="size-3" /> : null}
          <span className="truncate">{single ? single.displayName : gt`AI usage`}</span>
        </span>
        <span className="shrink-0 font-medium normal-case tracking-normal opacity-80">
          {showUsed ? gt`% used` : gt`% left`}
        </span>
      </div>
      <div className="flex flex-col gap-2">
        {rows.map((row) => {
          const displayed = usageLimitDisplayPercent(row.window.remaining, showUsed);
          return (
            <div key={row.key} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2 text-2xs">
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-sidebar-foreground">
                  {row.showIcon ? <ProviderGlyph item={row.item} /> : null}
                  <span className="truncate">{row.label}</span>
                </span>
                <span className="inline-flex shrink-0 items-baseline gap-1.5 tabular-nums">
                  {row.window.compactReset ? (
                    <span className="text-3xs text-muted-foreground/80">
                      {row.window.compactReset}
                    </span>
                  ) : null}
                  <span className={cn("font-semibold", toneTextClass(row.window.remaining))}>
                    {displayed}%
                  </span>
                </span>
              </div>
              <UsageBar
                color={row.item.color}
                remaining={row.window.remaining}
                timeLeft={row.window.timeLeft}
                showUsed={showUsed}
                showPaceTick
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface SidebarUsageIndicatorSurfaceProps {
  readonly items: readonly SidebarUsageProviderItem[];
  readonly unavailableItems?: readonly SidebarUnavailableUsageProvider[];
  readonly pinnedIds: readonly string[];
  readonly mode: SidebarUsageIndicatorMode;
  readonly showUsed: boolean;
  readonly onModeChange: (mode: SidebarUsageIndicatorMode) => void;
  readonly onToggleShowUsed: () => void;
  readonly onTogglePin: (providerId: string) => void;
  readonly onOpenUsage?: () => void;
  readonly className?: string;
}

export function SidebarUsageIndicatorSurface({
  items,
  unavailableItems = [],
  pinnedIds,
  mode,
  showUsed,
  onModeChange,
  onToggleShowUsed,
  onTogglePin,
  onOpenUsage,
  className,
}: SidebarUsageIndicatorSurfaceProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const pinnedItems = resolvePinnedUsageItems(items, pinnedIds);

  if (pinnedItems.length === 0) return null;

  const pinnedIdSet = new Set(pinnedItems.map((item) => item.id));
  const singlePinned = pinnedItems.length === 1 ? (pinnedItems[0] ?? null) : null;
  const singleWindowSummary =
    singlePinned && singlePinned.windows.length > 1
      ? singlePinned.windows
          .slice(0, 2)
          .map((window) => window.shortLabel)
          .join("/")
      : null;

  return (
    <div className={cn("px-2 pt-1.5 pb-1", className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={gt`AI usage limits`}
              className={cn(
                "w-full cursor-pointer rounded-lg border px-2.5 py-2 text-left transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
                open
                  ? "border-sidebar-border bg-accent/70"
                  : "border-sidebar-border/80 bg-sidebar-control-surface/70 hover:border-sidebar-border hover:bg-accent/50",
              )}
            />
          }
        >
          <CompactTriggerBody pinnedItems={pinnedItems} mode={mode} showUsed={showUsed} />
        </PopoverTrigger>

        <PopoverPopup
          side="top"
          align="center"
          sideOffset={6}
          padding="none"
          initialFocus={false}
          className="w-(--anchor-width) min-w-64 max-w-[calc(100vw-2rem)] overflow-hidden"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/80 px-3 py-2">
            <span className="text-xs font-semibold text-foreground">
              <T>Limits</T>
            </span>
            <div
              role="radiogroup"
              aria-label={gt`Sidebar usage display mode`}
              className="relative inline-grid h-6 grid-cols-2 items-center rounded-full bg-sidebar-control-surface p-0.5 ring-1 ring-border/70"
            >
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-[calc(50%-2px)] rounded-full bg-background shadow-xs transition-transform duration-150 ease-out motion-reduce:transition-none",
                  mode === "complete" ? "translate-x-full" : "translate-x-0",
                )}
              />
              <button
                type="button"
                role="radio"
                aria-checked={mode === "simple"}
                onClick={() => onModeChange("simple")}
                className={cn(
                  "relative z-10 flex h-full cursor-pointer items-center justify-center rounded-full px-2.5 text-2xs font-medium leading-none transition-colors select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                  mode === "simple"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <T>Simple</T>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === "complete"}
                onClick={() => onModeChange("complete")}
                className={cn(
                  "relative z-10 flex h-full cursor-pointer items-center justify-center rounded-full px-2.5 text-2xs font-medium leading-none transition-colors select-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                  mode === "complete"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <T>Complete</T>
              </button>
            </div>
          </div>

          <div className="max-h-72 divide-y divide-border/70 overflow-y-auto">
            {items.map((item) => {
              const isPinned = pinnedIdSet.has(item.id);
              const canUnpin = !isPinned || pinnedItems.length > 1;
              return (
                <div key={item.id} className="flex flex-col gap-1.5 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                      <ProviderGlyph item={item} />
                      <span className="truncate">{item.displayName}</span>
                    </span>
                    <SharedTooltipTrigger
                      render={
                        <button
                          type="button"
                          disabled={!canUnpin}
                          aria-pressed={isPinned}
                          aria-label={
                            isPinned
                              ? gt`Unpin ${{ provider: item.displayName }} from sidebar`
                              : gt`Pin ${{ provider: item.displayName }} to sidebar`
                          }
                          onClick={() => onTogglePin(item.id)}
                          className={cn(
                            "inline-flex size-5.5 shrink-0 items-center justify-center rounded-md transition-colors duration-120 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            canUnpin ? "cursor-pointer" : "cursor-default opacity-60",
                            isPinned
                              ? "bg-accent text-foreground"
                              : "text-muted-foreground/70 hover:bg-accent/60 hover:text-foreground",
                          )}
                        />
                      }
                      label={
                        isPinned
                          ? pinnedItems.length === 1
                            ? gt`At least 1 provider stays pinned`
                            : gt`Pinned to sidebar (click to unpin)`
                          : gt`Pin to sidebar (max 2)`
                      }
                    >
                      <PinIcon className={cn("size-3", isPinned && "fill-current")} aria-hidden />
                    </SharedTooltipTrigger>
                  </div>

                  <div className="flex flex-col gap-1">
                    {item.windows.map((window) => {
                      const displayed = usageLimitDisplayPercent(window.remaining, showUsed);
                      return (
                        <div
                          key={window.id}
                          className="grid grid-cols-[minmax(1.75rem,auto)_minmax(0,1fr)_minmax(2.25rem,auto)_minmax(1.75rem,auto)] items-center gap-2 text-2xs tabular-nums"
                        >
                          <span className="truncate text-muted-foreground">
                            {window.shortLabel}
                          </span>
                          <UsageBar
                            color={item.color}
                            remaining={window.remaining}
                            timeLeft={window.timeLeft}
                            showUsed={showUsed}
                            showPaceTick
                          />
                          <span
                            className={cn(
                              "text-right font-semibold",
                              toneTextClass(window.remaining),
                            )}
                          >
                            {displayed}%
                          </span>
                          <span className="truncate text-right text-3xs text-muted-foreground/80">
                            {window.compactReset ?? ""}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {unavailableItems.map((item) => (
              <div key={item.id} className="flex flex-col gap-1 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <ProviderGlyph item={item} />
                    <span className="truncate">{item.displayName}</span>
                  </span>
                  {item.needsUsageAccess && onOpenUsage ? (
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        onOpenUsage();
                      }}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-2xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <T>Enable</T>
                      <ArrowUpRightIcon className="size-3" aria-hidden />
                    </button>
                  ) : null}
                </div>
                <span className="text-3xs text-muted-foreground/85">
                  {item.needsUsageAccess
                    ? gt`Allow usage access in Usage to show limits.`
                    : (item.notice ?? gt`Limits unavailable.`)}
                </span>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border/80 bg-muted/30 px-3 py-1.5 text-2xs text-muted-foreground">
            <button
              type="button"
              onClick={onToggleShowUsed}
              className="cursor-pointer rounded px-1 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {showUsed ? gt`% used` : gt`% left`} ⇄
            </button>
            <span className="tabular-nums">
              {singlePinned
                ? singleWindowSummary
                  ? gt`1 pinned · ${{ windows: singleWindowSummary }}`
                  : gt`1 pinned`
                : gt`2 pinned`}
            </span>
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}

export const SidebarUsageIndicator = memo(function SidebarUsageIndicator() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const visible = useClientSettings((settings) => settings.sidebarUsageIndicatorVisible);
  const mode = useClientSettings((settings) => settings.sidebarUsageIndicatorMode);
  const pinnedIds = useClientSettings((settings) => settings.sidebarUsageIndicatorPinnedIds);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const nowMinute = useNowMinute();

  if (!visible) return null;

  const now = Date.parse(nowMinute);
  const items = buildSidebarUsageItems(presentations, now, gt`now`);
  if (items.length === 0) return null;

  const unavailableItems = buildSidebarUnavailableUsageProviders(presentations, items, messages);
  const availableIds = items.map((item) => item.id);

  return (
    <SidebarUsageIndicatorSurface
      items={items}
      unavailableItems={unavailableItems}
      pinnedIds={pinnedIds}
      mode={mode}
      showUsed={showUsed}
      onModeChange={(nextMode) => {
        void updateClientSettings({ sidebarUsageIndicatorMode: nextMode });
      }}
      onToggleShowUsed={() => {
        void updateClientSettings({ usageLimitsShowUsed: !showUsed });
      }}
      onTogglePin={(providerId) => {
        void updateClientSettings({
          sidebarUsageIndicatorPinnedIds: [
            ...nextPinnedUsageIds(pinnedIds, providerId, availableIds),
          ],
        });
      }}
      onOpenUsage={() => {
        void navigate({ to: "/usage" });
      }}
    />
  );
});
