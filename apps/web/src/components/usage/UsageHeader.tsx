import { useAtomValue } from "@effect/atom-react";
import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageProviderKind,
} from "@harpia/contracts";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
} from "@harpia/client-runtime/state/usage-progress";
import { isCompatibleUsageContractVersion, type MergedUsage } from "@harpia/shared/usageMerge";
import { formatUsageContractMismatch } from "@harpia/shared/usageFormatCopy";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { ChevronDownIcon, CircleAlertIcon, SlidersHorizontalIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { cn } from "../../lib/utils";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import type { EnvironmentUsageStatus } from "../../state/usage";
import { AppRouteModalClose } from "../AppRouteModal";
import { ProjectPinButton } from "../ProjectPinButton";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { Button, InlineButton } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { UsagePagePreferences, UsageTab } from "./usagePagePreferences";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";
import { METRIC_OPTIONS, WINDOW_OPTIONS, type UsageMetric } from "./usageShortcuts";

const OVERVIEW_METRIC_OPTIONS = METRIC_OPTIONS.filter(
  (option): option is Extract<(typeof METRIC_OPTIONS)[number], { value: "cost" | "tokens" }> =>
    option.value !== "limits",
);

const providerLabel = (provider: UsageProviderKind) => PROVIDER_PRESENTATION[provider].label;

function ProviderMark({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}

function UsageCoverageNotice({
  environments,
  duplicateSources,
  contractMismatches,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
}) {
  const gt = useGT();
  const m = useMessages();
  const failed = environments.filter((environment) => environment.error !== null);
  const mismatchByEnvironment = new Map(
    contractMismatches.map((mismatch) => [mismatch.environmentId, mismatch]),
  );
  const incompatible = environments.flatMap((environment) => {
    const mismatch = mismatchByEnvironment.get(environment.environmentId);
    return mismatch === undefined ? [] : [{ environment, mismatch }];
  });
  if (failed.length === 0 && incompatible.length === 0 && duplicateSources.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground">
      {failed.map((environment) => (
        <span key={environment.label}>
          {gt`${{ environment: environment.label }}: ${{ error: environment.error }}`}
        </span>
      ))}
      {incompatible.map(({ environment, mismatch }) => (
        <span key={environment.environmentId}>
          {formatUsageContractMismatch(environment.label, mismatch, m)}
        </span>
      ))}
      {duplicateSources.length > 0 ? (
        <span>
          {gt`Counted once across environments sharing a transcript directory: ${{ sources: duplicateSources.join(", ") }}`}
        </span>
      ) : null}
    </div>
  );
}

function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
  showUsageStatus,
  refreshing,
  isPartial,
  duplicateSources,
  contractMismatches,
  onOpenModelPrices,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  readonly showUsageStatus: boolean;
  readonly refreshing: boolean;
  readonly isPartial: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onOpenModelPrices: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [menuOpen, setMenuOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    environments,
    (environment) => environment.environmentId,
    menuOpen,
  );
  const allSelected = selectedEnvironmentIds === null;
  const label = allSelected
    ? gt`All environments`
    : selectedEnvironments.length === 1
      ? selectedEnvironments[0]!.label
      : gt`${plural(
          { count: selectedEnvironments.length },
          {
            one: part`${{ count: selectedEnvironments.length }} environments`,
            other: part`${{ count: selectedEnvironments.length }} environments`,
          },
        )}`;
  const hasIssue =
    selectedEnvironments.some((environment) => environment.error !== null) ||
    contractMismatches.length > 0;

  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger render={<InlineButton />} className="group/usage-environment min-w-0 max-w-full">
        <WorkspaceBreadcrumbText>{label}</WorkspaceBreadcrumbText>
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {showUsageStatus && hasIssue ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-foreground"
              aria-label={gt`Some environments could not report usage`}
            />
          ) : (
            <ChevronDownIcon
              className="size-3.5 opacity-60 transition-opacity group-hover/usage-environment:opacity-100 group-focus-visible/usage-environment:opacity-100 group-data-popup-open/usage-environment:opacity-100"
              aria-hidden
            />
          )}
        </span>
      </MenuTrigger>
      <MenuPopup
        align="start"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (environment) => environment.environmentId,
            (environment) => setEnvironmentPinned(environment.environmentId, !environment.pinned),
          )
        }
      >
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {orderedEnvironments.map((environment, index) => {
          const checked =
            selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId);
          const progress = usageEnvironmentProgress(environment, refreshing);
          const status =
            environment.error !== null
              ? gt`Unavailable`
              : environment.summary !== null &&
                  !isCompatibleUsageContractVersion(
                    environment.summary.contractVersion,
                    USAGE_CONTRACT_VERSION,
                  )
                ? gt`Update required`
                : !environment.isConnected
                  ? gt`Connecting…`
                  : progress.phase === "loading"
                    ? gt`Scanning…`
                    : progress.phase === "stale"
                      ? gt`Refreshing…`
                      : progress.phase === "partway"
                        ? updatingProvidersLabel(progress.providers, providerLabel, m)
                        : gt({ context: "environment usage status" })`Ready`;
          const showPinnedBreak = isPinnedSectionBoundary(
            orderedEnvironments,
            index,
            (candidate) => candidate.pinned,
          );
          return (
            <Fragment key={environment.environmentId}>
              {showPinnedBreak ? <MenuSeparator /> : null}
              <MenuCheckboxItem
                data-pin-item-id={environment.environmentId}
                checked={checked}
                closeOnClick={false}
                onCheckedChange={(nextChecked) => {
                  const next = new Set(selectedEnvironments.map((entry) => entry.environmentId));
                  if (nextChecked) next.add(environment.environmentId);
                  else next.delete(environment.environmentId);
                  onSelectionChange(next.size === environments.length ? null : next);
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{environment.label}</span>
                  {showUsageStatus ? (
                    <span
                      className={cn(
                        "shrink-0 text-xs text-muted-foreground",
                        environment.error !== null && "text-destructive",
                      )}
                    >
                      {status}
                    </span>
                  ) : null}
                  <ProjectPinButton
                    name={environment.label}
                    pinned={environment.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() =>
                      setEnvironmentPinned(environment.environmentId, !environment.pinned)
                    }
                  />
                </span>
              </MenuCheckboxItem>
            </Fragment>
          );
        })}
        {environments.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>No environments connected.</T>
          </p>
        ) : null}
        {showUsageStatus && isPartial ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>Totals are partial while selected environments scan.</T>
          </p>
        ) : null}
        {showUsageStatus ? (
          <UsageCoverageNotice
            environments={selectedEnvironments}
            duplicateSources={duplicateSources}
            contractMismatches={contractMismatches}
          />
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Model prices</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function UsageProviderFilter({
  hiddenProviders,
  onChange,
}: {
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
}) {
  const gt = useGT();
  const visible = PROVIDER_ORDER.filter((provider) => !hiddenProviders.has(provider));
  const label =
    visible.length === PROVIDER_ORDER.length
      ? gt`All providers`
      : visible.length === 0
        ? gt`No providers`
        : visible.length === 1
          ? PROVIDER_PRESENTATION[visible[0]!].label
          : gt`${plural(
              { count: visible.length },
              {
                one: part`${{ count: visible.length }} providers`,
                other: part`${{ count: visible.length }} providers`,
              },
            )}`;

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-provider min-w-0 max-w-full">
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-provider:opacity-100 group-focus-visible/usage-provider:opacity-100 group-data-popup-open/usage-provider:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={hiddenProviders.size === 0}
          closeOnClick={false}
          onCheckedChange={(checked) => onChange(checked ? [] : PROVIDER_ORDER)}
        >
          <T>All providers</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {PROVIDER_ORDER.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onChange(
                PROVIDER_ORDER.filter((entry) =>
                  entry === provider ? !checked : hiddenProviders.has(entry),
                ),
              )
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderMark provider={provider} className="size-3.5" />
              <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function TelemetryEnvironmentSelector({
  environments,
  selectedEnvironmentId,
  onSelect,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const active = environments.find((env) => env.environmentId === selectedEnvironmentId);

  if (environments.length === 0) {
    return (
      <span className="truncate text-xs text-muted-foreground">
        <T>No environments</T>
      </span>
    );
  }

  return (
    <Select
      value={selectedEnvironmentId ?? ""}
      onValueChange={(value) => {
        if (value) onSelect(value as EnvironmentId);
      }}
    >
      <SelectTrigger
        aria-label={gt`Telemetry environment`}
        size="compact"
        variant="ghost"
        className="w-auto min-w-0 max-w-52"
      >
        <SelectValue>{active?.label ?? gt`Select environment`}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {environments.map((environment) => (
          <SelectItem key={environment.environmentId} value={environment.environmentId}>
            <span className="flex items-center gap-2">
              <span className="truncate">{environment.label}</span>
              {!environment.isConnected ? (
                <span className="text-2xs text-muted-foreground">
                  <T>Offline</T>
                </span>
              ) : null}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export interface UsageHeaderProps {
  readonly activeTab: UsageTab;
  readonly onSelectTab: (tab: UsageTab) => void;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onEnvironmentSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  readonly telemetryEnvironmentId: EnvironmentId | null;
  readonly onTelemetryEnvironmentChange: (environmentId: EnvironmentId) => void;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onHiddenProvidersChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
  readonly metric: UsageMetric;
  readonly onSelectMetric: (metric: UsageMetric) => void;
  readonly windowDays: UsagePagePreferences["windowDays"];
  readonly onSelectWindow: (days: number) => void;
  readonly windowLabel: string;
  readonly isRefreshing: boolean;
  readonly refreshingUsage: boolean;
  readonly isPartial: boolean;
  readonly canReadDiagnostics: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onRefresh: () => void;
  readonly onOpenModelPrices: () => void;
  readonly shortcutTitle: (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => string;
}

export function UsageHeader({
  activeTab,
  onSelectTab,
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onEnvironmentSelectionChange,
  telemetryEnvironmentId,
  onTelemetryEnvironmentChange,
  hiddenProviders,
  onHiddenProvidersChange,
  metric,
  onSelectMetric,
  windowDays,
  onSelectWindow,
  windowLabel,
  isRefreshing,
  refreshingUsage,
  isPartial,
  canReadDiagnostics,
  duplicateSources,
  contractMismatches,
  onRefresh,
  onOpenModelPrices,
  shortcutTitle,
}: UsageHeaderProps) {
  const gt = useGT();
  const m = useMessages();
  const isOverview = activeTab === "overview";
  const isLimits = activeTab === "limits";
  const isTelemetryTab = !isOverview && !isLimits;
  const overviewMetric: "cost" | "tokens" = metric === "tokens" ? "tokens" : "cost";
  const windowOptionLabel = WINDOW_OPTIONS.find((option) => option.days === windowDays)?.label;
  const overviewMetricLabel = OVERVIEW_METRIC_OPTIONS.find(
    (option) => option.value === overviewMetric,
  )?.label;

  const tabs: readonly { readonly value: UsageTab; readonly label: string }[] = [
    { value: "overview", label: gt`Overview` },
    { value: "limits", label: gt`Limits` },
    { value: "actions", label: gt`Actions` },
    { value: "sessions", label: gt`Sessions` },
    { value: "scopes", label: gt`Scopes` },
  ];

  const refreshLabel = isLimits
    ? gt`Refresh limits`
    : isOverview
      ? gt`Refresh usage`
      : gt`Refresh telemetry`;

  const refreshDisabled =
    isRefreshing ||
    (isOverview && !canReadDiagnostics) ||
    (isTelemetryTab && telemetryEnvironmentId === null);

  return (
    <header className="@container/usage-header flex shrink-0 flex-col border-b">
      <div className="flex min-h-12 items-center gap-1 ps-5 pe-2">
        <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 @4xl/usage-header:flex">
          <WorkspaceBreadcrumb ariaLabel={gt`Usage breadcrumb`} className="min-w-0">
            <WorkspaceBreadcrumbItem>
              <h1>
                <T>Usage</T>
              </h1>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            {isTelemetryTab ? (
              <WorkspaceBreadcrumbItem current className="min-w-10 shrink">
                <TelemetryEnvironmentSelector
                  environments={environments}
                  selectedEnvironmentId={telemetryEnvironmentId}
                  onSelect={onTelemetryEnvironmentChange}
                />
              </WorkspaceBreadcrumbItem>
            ) : (
              <>
                <WorkspaceBreadcrumbItem className="min-w-10 shrink">
                  <UsageEnvironmentFilter
                    environments={environments}
                    selectedEnvironments={selectedEnvironments}
                    selectedEnvironmentIds={selectedEnvironmentIds}
                    onSelectionChange={onEnvironmentSelectionChange}
                    showUsageStatus={isOverview}
                    refreshing={refreshingUsage}
                    isPartial={isPartial}
                    duplicateSources={duplicateSources}
                    contractMismatches={contractMismatches}
                    onOpenModelPrices={onOpenModelPrices}
                  />
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem current className="min-w-10">
                  <UsageProviderFilter
                    hiddenProviders={hiddenProviders}
                    onChange={onHiddenProvidersChange}
                  />
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>

          {isOverview ? (
            <span className="hidden min-w-0 truncate text-xs text-muted-foreground @7xl/usage-header:block">
              {windowLabel}
            </span>
          ) : null}

          <div className="ms-auto hidden shrink-0 items-center justify-end gap-2 @4xl/usage-header:flex">
            {isOverview ? (
              <>
                <ToggleGroup
                  aria-label={gt`Usage period`}
                  variant="segmented"
                  value={[String(windowDays)]}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value) onSelectWindow(Number(value));
                  }}
                >
                  {WINDOW_OPTIONS.map((option) => (
                    <Toggle
                      key={option.days}
                      value={String(option.days)}
                      title={shortcutTitle(option)}
                    >
                      {m(option.label)}
                    </Toggle>
                  ))}
                </ToggleGroup>
                <ToggleGroup
                  aria-label={gt`Usage metric`}
                  variant="segmented"
                  value={[overviewMetric]}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value === "cost" || value === "tokens") onSelectMetric(value);
                  }}
                >
                  {OVERVIEW_METRIC_OPTIONS.map((option) => (
                    <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
                      {m(option.label)}
                    </Toggle>
                  ))}
                </ToggleGroup>
              </>
            ) : null}
            <Button
              onClick={onRefresh}
              aria-label={refreshLabel}
              aria-busy={isRefreshing}
              disabled={refreshDisabled}
              size="icon-sm"
              variant="ghost"
            >
              <RefreshIcon size="sm" refreshing={isRefreshing} />
            </Button>
          </div>

          <div className="ms-auto flex shrink-0 items-center justify-end gap-1 @4xl/usage-header:hidden">
            {isOverview ? (
              <>
                <Select
                  value={String(windowDays)}
                  onValueChange={(value) => onSelectWindow(Number(value))}
                >
                  <SelectTrigger
                    aria-label={gt`Usage period`}
                    size="compact"
                    variant="ghost"
                    className="w-auto min-w-0"
                  >
                    <SelectValue>{windowOptionLabel && m(windowOptionLabel)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {WINDOW_OPTIONS.map((option) => (
                      <SelectItem
                        key={option.days}
                        value={String(option.days)}
                        title={shortcutTitle(option)}
                      >
                        {m(option.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  value={overviewMetric}
                  onValueChange={(value) => {
                    if (value === "cost" || value === "tokens") onSelectMetric(value);
                  }}
                >
                  <SelectTrigger
                    aria-label={gt`Usage metric`}
                    size="compact"
                    variant="ghost"
                    className="w-auto min-w-0"
                  >
                    <SelectValue>{overviewMetricLabel && m(overviewMetricLabel)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {OVERVIEW_METRIC_OPTIONS.map((option) => (
                      <SelectItem
                        key={option.value}
                        value={option.value}
                        title={shortcutTitle(option)}
                      >
                        {m(option.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </>
            ) : null}
            <Button
              onClick={onRefresh}
              aria-label={refreshLabel}
              aria-busy={isRefreshing}
              disabled={refreshDisabled}
              size="icon-sm"
              variant="ghost"
            >
              <RefreshIcon size="sm" refreshing={isRefreshing} />
            </Button>
          </div>
        </div>
        <AppRouteModalClose />
      </div>

      <nav
        aria-label={gt`Usage sections`}
        role="tablist"
        className="flex items-center gap-1 overflow-x-auto px-5 pb-2"
      >
        {tabs.map((tab) => {
          const selected = activeTab === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onSelectTab(tab.value)}
              className={cn(
                "shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                selected
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
