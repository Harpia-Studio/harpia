import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  TelemetryActionSummary,
} from "@harpia/contracts";
import { formatCount, formatTokens } from "@harpia/shared/usageFormat";
import { Atom } from "effect/reactivity";
import { T, useGT, useLocale } from "gt-react";
import { AlertCircleIcon, ChevronRightIcon, FolderIcon, SearchIcon, XIcon } from "lucide-react";
import { useImperativeHandle, useState, type Ref } from "react";

import { cn } from "../../lib/utils";
import { environmentProjects } from "../../state/projects";
import {
  formatTelemetryDuration,
  formatTelemetryUsd,
  useTelemetrySessionTimeline,
} from "../../state/telemetry";
import { environmentThreadShells } from "../../state/threads";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import {
  TelemetryActionDetailSheet,
  TelemetryUnsupportedBanner,
  telemetryStatusVariant,
} from "./UsageActionsTab";
import {
  buildProjectNameMap,
  buildTelemetrySessionList,
  formatCompactRelativeTime,
  type TelemetrySessionListItem,
} from "./usageSessions.logic";

const EMPTY_THREADS_ATOM = Atom.make<readonly OrchestrationV2ThreadShell[]>([]).pipe(
  Atom.withLabel("web-telemetry:empty-threads"),
);

const TIMELINE_PAGE_LIMIT = 50;

function SessionListRow({
  item,
  selected,
  onSelect,
}: {
  readonly item: TelemetrySessionListItem;
  readonly selected: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const relative = formatCompactRelativeTime(item.lastActivityMs);
  return (
    <button
      type="button"
      onClick={() => onSelect(item.id)}
      className={cn(
        "flex w-full flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors",
        selected
          ? "border-primary/50 bg-primary/10 text-foreground"
          : "border-transparent hover:bg-muted/50 text-foreground/90",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-medium">{item.title}</span>
        {item.isRunning ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-primary">
            <span className="size-1.5 rounded-full bg-primary" aria-hidden />
            <T>Working</T>
          </span>
        ) : relative ? (
          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{relative}</span>
        ) : null}
      </div>
      {item.projectName ? (
        <span className="inline-flex items-center gap-1 truncate text-2xs text-muted-foreground">
          <FolderIcon className="size-3 shrink-0 opacity-65" aria-hidden />
          <span className="truncate">{item.projectName}</span>
        </span>
      ) : null}
    </button>
  );
}

export function UsageSessionsTab({
  environmentId,
  environmentLabel,
  initialThreadId,
  refreshRef,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly initialThreadId: string | null;
  readonly refreshRef?: Ref<{ readonly refresh: () => void }>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const threads = useAtomValue(
    environmentId !== null
      ? environmentThreadShells.environmentThreadsAtom(environmentId)
      : EMPTY_THREADS_ATOM,
  );
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const [searchQuery, setSearchQuery] = useState("");
  const [threadSelection, setThreadSelection] = useState<{
    readonly fromInitial: string | null;
    readonly selected: string;
  }>({
    fromInitial: initialThreadId,
    selected: initialThreadId ?? "",
  });
  const [pagination, setPagination] = useState<{
    readonly scopeKey: string;
    readonly afterSequence: number | undefined;
    readonly accumulated: readonly TelemetryActionSummary[];
  }>({
    scopeKey: "",
    afterSequence: undefined,
    accumulated: [],
  });
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);

  const projectNames = buildProjectNameMap(allProjects, environmentId);
  const grouped = buildTelemetrySessionList(threads, projectNames, searchQuery);
  const fullList = buildTelemetrySessionList(threads, projectNames, "");

  const selectedThreadId =
    threadSelection.fromInitial === initialThreadId
      ? threadSelection.selected
      : (initialThreadId ?? "");

  const effectiveThreadId = selectedThreadId || grouped.all[0]?.id || fullList.all[0]?.id || "";
  const scopeKey = `${environmentId ?? ""}|${effectiveThreadId}`;
  const afterSequence = pagination.scopeKey === scopeKey ? pagination.afterSequence : undefined;
  const accumulated = pagination.scopeKey === scopeKey ? pagination.accumulated : [];

  const timeline = useTelemetrySessionTimeline(
    environmentId,
    effectiveThreadId
      ? {
          threadId: effectiveThreadId,
          ...(afterSequence !== undefined ? { afterSequence } : {}),
          limit: TIMELINE_PAGE_LIMIT,
        }
      : null,
  );

  useImperativeHandle(refreshRef, () => ({
    refresh: () => {
      timeline.refresh();
    },
  }));

  const displayedActions: readonly TelemetryActionSummary[] = (() => {
    if (afterSequence === undefined) {
      return timeline.data?.actions ?? [];
    }
    if (!timeline.data) return accumulated;
    const seen = new Set(accumulated.map((item) => item.id));
    const merged = [...accumulated];
    for (const item of timeline.data.actions) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  })();

  if (environmentId === null) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Connect an environment to inspect session timelines.</T>
      </p>
    );
  }

  if (timeline.status === "unsupported") {
    return <TelemetryUnsupportedBanner environmentLabel={environmentLabel} />;
  }

  const activeSession = fullList.all.find((item) => item.id === effectiveThreadId) ?? null;

  const handleSelectSession = (threadId: string) => {
    setThreadSelection({
      fromInitial: initialThreadId,
      selected: threadId,
    });
  };

  const handleLoadMore = () => {
    if (!timeline.data?.hasMore || timeline.data.nextAfterSequence === null) return;
    setPagination({
      scopeKey,
      accumulated: displayedActions,
      afterSequence: timeline.data.nextAfterSequence,
    });
  };

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[19rem_minmax(0,1fr)]">
      <aside className="flex flex-col gap-3 rounded-xl border border-border/70 bg-muted/15 p-3">
        <div className="flex items-center gap-1.5">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <Input
            size="compact"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={gt`Search sessions by title…`}
            aria-label={gt`Search sessions`}
          />
          {searchQuery.length > 0 ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={() => setSearchQuery("")}
              aria-label={gt`Clear session search`}
            >
              <XIcon className="size-3.5" aria-hidden />
            </Button>
          ) : null}
        </div>

        <div className="flex max-h-[34rem] flex-col gap-3 overflow-y-auto pe-0.5">
          {grouped.all.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">
              {searchQuery.trim().length > 0 ? (
                <T>No sessions match your search.</T>
              ) : (
                <T>No sessions found on this environment.</T>
              )}
            </p>
          ) : (
            <>
              {grouped.active.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between px-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                    <span>
                      <T>Current sessions</T>
                    </span>
                    <span className="tabular-nums">{grouped.active.length}</span>
                  </div>
                  {grouped.active.map((item) => (
                    <SessionListRow
                      key={item.id}
                      item={item}
                      selected={item.id === effectiveThreadId}
                      onSelect={handleSelectSession}
                    />
                  ))}
                </div>
              ) : null}

              {grouped.history.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between px-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                    <span>
                      <T>History</T>
                    </span>
                    <span className="tabular-nums">{grouped.history.length}</span>
                  </div>
                  {grouped.history.map((item) => (
                    <SessionListRow
                      key={item.id}
                      item={item}
                      selected={item.id === effectiveThreadId}
                      onSelect={handleSelectSession}
                    />
                  ))}
                </div>
              ) : null}
            </>
          )}
        </div>
      </aside>

      <div className="flex min-w-0 flex-col gap-5">
        {activeSession ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {activeSession.title}
              </h2>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                {activeSession.projectName ? (
                  <span className="inline-flex items-center gap-1">
                    <FolderIcon className="size-3" aria-hidden />
                    {activeSession.projectName}
                  </span>
                ) : null}
                {activeSession.isRunning ? (
                  <Badge variant="info" size="sm">
                    <T>Working</T>
                  </Badge>
                ) : activeSession.lastActivityMs > 0 ? (
                  <span>{formatCompactRelativeTime(activeSession.lastActivityMs)}</span>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {!effectiveThreadId ? (
          <p className="text-sm text-muted-foreground">
            <T>Select a session on the left to inspect its telemetry timeline.</T>
          </p>
        ) : timeline.status === "loading" && !timeline.data ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : timeline.status === "error" ? (
          <Alert variant="error">
            <AlertCircleIcon className="size-4" aria-hidden />
            <AlertTitle>
              <T>Could not load session timeline</T>
            </AlertTitle>
            <AlertDescription>{timeline.error}</AlertDescription>
          </Alert>
        ) : timeline.data ? (
          <>
            <section className="grid grid-cols-2 gap-4 rounded-xl border border-border/70 bg-muted/20 p-4 md:grid-cols-5">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">
                  <T>Session cost</T>
                </span>
                <span className="text-lg font-semibold text-foreground tabular-nums">
                  {timeline.data.cost.coverage.totalRows > 0 &&
                  timeline.data.cost.coverage.pricedCount === 0 ? (
                    <T>Unpriced</T>
                  ) : (
                    formatTelemetryUsd(timeline.data.cost.totalUsd)
                  )}
                </span>
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {timeline.data.cost.totalNanoUsd} nUSD
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">
                  <T>Actions</T>
                </span>
                <span className="text-lg font-semibold text-foreground tabular-nums">
                  {formatCount(timeline.data.summary.actionCount, locale)}
                </span>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {gt`${{ failed: formatCount(timeline.data.summary.failedActionCount, locale) }} failed`}
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">
                  <T>Total duration</T>
                </span>
                <span className="text-lg font-semibold text-foreground tabular-nums">
                  {formatTelemetryDuration(timeline.data.summary.totalDurationMs)}
                </span>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {gt`${{ tools: timeline.data.summary.tools.length }} distinct tools`}
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">
                  <T>Tokens</T>
                </span>
                <span className="text-lg font-semibold text-foreground tabular-nums">
                  {formatTokens(
                    timeline.data.cost.tokens.inputTokens +
                      timeline.data.cost.tokens.cachedInputTokens +
                      timeline.data.cost.tokens.cacheCreationTokens +
                      timeline.data.cost.tokens.outputTokens +
                      timeline.data.cost.tokens.reasoningTokens,
                    locale,
                  )}
                </span>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {gt`${{ cached: formatTokens(timeline.data.cost.tokens.cachedInputTokens, locale) }} cached`}
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">
                  <T>Coverage</T>
                </span>
                <span className="text-lg font-semibold text-foreground tabular-nums">
                  {timeline.data.cost.coverage.pricedCount}/{timeline.data.cost.coverage.totalRows}
                </span>
                <span className="text-2xs text-muted-foreground">
                  {timeline.data.cost.pricingCatalogVersion}
                </span>
              </div>
            </section>

            {timeline.data.cost.assumptions.length > 0 || timeline.data.cost.issues.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {timeline.data.cost.assumptions.map((item) => (
                  <Badge key={item.code} variant="outline" size="sm" title={item.detail}>
                    {gt`Assumption: ${{ code: item.code }} (${{ count: item.count }})`}
                  </Badge>
                ))}
                {Array.from(
                  timeline.data.cost.issues
                    .reduce((acc, item) => {
                      const existing = acc.get(item.code);
                      if (existing) {
                        acc.set(item.code, {
                          code: item.code,
                          count: existing.count + 1,
                          detail: existing.detail,
                        });
                      } else {
                        acc.set(item.code, { code: item.code, count: 1, detail: item.detail });
                      }
                      return acc;
                    }, new Map<string, { readonly code: string; readonly count: number; readonly detail: string }>())
                    .values(),
                ).map((item) => (
                  <Badge key={item.code} variant="warning" size="sm" title={item.detail}>
                    {item.count > 1
                      ? gt`Issue: ${{ code: item.code }} (${{ count: item.count }})`
                      : gt`Issue: ${{ code: item.code }}`}
                  </Badge>
                ))}
              </div>
            ) : null}

            {timeline.data.cost.groups.length > 0 ? (
              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-medium text-foreground">
                  <T>Cost breakdown by model</T>
                </h3>
                <div className="divide-y divide-border/60 rounded-xl border border-border/70">
                  {timeline.data.cost.groups.map((group) => (
                    <div
                      key={group.key}
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
                    >
                      <span className="font-mono text-foreground">{group.key}</span>
                      <span className="flex items-center gap-3 text-muted-foreground tabular-nums">
                        <span>{formatTelemetryUsd(group.totalUsd)}</span>
                        <span>
                          {formatTokens(
                            group.tokens.inputTokens +
                              group.tokens.cachedInputTokens +
                              group.tokens.cacheCreationTokens +
                              group.tokens.outputTokens +
                              group.tokens.reasoningTokens,
                            locale,
                          )}
                        </span>
                        <span>
                          {gt`${{ priced: group.pricedCount }}/${{ rows: group.pricedCount + group.unpricedCount }} priced`}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-medium text-foreground">
                  <T>Correlated action stages</T>
                </h3>
                {timeline.data.summary.providers.length > 0 ? (
                  <div className="flex items-center gap-1">
                    {timeline.data.summary.providers.map((provider) => (
                      <Badge key={provider} variant="outline" size="sm">
                        {provider}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>

              {displayedActions.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No actions recorded for this session.</T>
                </p>
              ) : (
                <div className="divide-y divide-border/60 rounded-xl border border-border/70">
                  {displayedActions.map((action) => (
                    <button
                      key={action.id}
                      type="button"
                      onClick={() => setSelectedActionId(action.id)}
                      className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40"
                    >
                      <Badge variant={telemetryStatusVariant(action.status)} size="sm">
                        {action.status}
                      </Badge>
                      <span className="w-36 shrink-0 truncate font-mono text-xs text-foreground">
                        {action.toolName}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                        {action.inputPreview ?? gt`(no input)`}
                      </span>
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                        {gt`seq ${{ start: action.startSequence }}-${{ end: action.endSequence }}`}
                      </span>
                      <span
                        className={cn(
                          "w-12 shrink-0 text-right font-mono text-xs tabular-nums",
                          action.exitCode !== null && action.exitCode !== 0
                            ? "text-destructive-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {action.exitCode !== null ? `exit ${action.exitCode}` : ""}
                      </span>
                      <span className="w-16 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums">
                        {formatTelemetryDuration(action.durationMs)}
                      </span>
                      <ChevronRightIcon
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    </button>
                  ))}
                </div>
              )}

              {timeline.data.hasMore ? (
                <div className="flex justify-center pt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={timeline.isPending}
                    onClick={handleLoadMore}
                  >
                    <T>Load more actions</T>
                  </Button>
                </div>
              ) : null}
            </section>
          </>
        ) : null}

        <TelemetryActionDetailSheet
          environmentId={environmentId}
          actionId={selectedActionId}
          onClose={() => setSelectedActionId(null)}
        />
      </div>
    </div>
  );
}
