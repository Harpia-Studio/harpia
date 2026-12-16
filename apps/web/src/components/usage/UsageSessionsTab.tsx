import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  TelemetryActionSummary,
} from "@harpia/contracts";
import { formatCount, formatTokens } from "@harpia/shared/usageFormat";
import { Atom } from "effect/reactivity";
import { T, useGT, useLocale } from "gt-react";
import { AlertCircleIcon, ChevronRightIcon } from "lucide-react";
import { useImperativeHandle, useState, type Ref } from "react";

import { cn } from "../../lib/utils";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import {
  TelemetryActionDetailSheet,
  TelemetryUnsupportedBanner,
  telemetryStatusVariant,
} from "./UsageActionsTab";

const EMPTY_THREADS_ATOM = Atom.make<readonly OrchestrationV2ThreadShell[]>([]).pipe(
  Atom.withLabel("web-telemetry:empty-threads"),
);

const TIMELINE_PAGE_LIMIT = 50;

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
  const [threadSelection, setThreadSelection] = useState<{
    readonly fromInitial: string | null;
    readonly selected: string;
    readonly manual: string;
  }>({
    fromInitial: initialThreadId,
    selected: initialThreadId ?? "",
    manual: initialThreadId ?? "",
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

  const selectedThreadId =
    threadSelection.fromInitial === initialThreadId
      ? threadSelection.selected
      : (initialThreadId ?? "");
  const manualThreadId =
    threadSelection.fromInitial === initialThreadId
      ? threadSelection.manual
      : (initialThreadId ?? "");

  const effectiveThreadId = selectedThreadId || threads[0]?.id || "";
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

  const activeThread = threads.find((thread) => thread.id === effectiveThreadId);

  const handleLoadMore = () => {
    if (!timeline.data?.hasMore || timeline.data.nextAfterSequence === null) return;
    setPagination({
      scopeKey,
      accumulated: displayedActions,
      afterSequence: timeline.data.nextAfterSequence,
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        {threads.length > 0 ? (
          <Select
            value={effectiveThreadId}
            onValueChange={(value) => {
              if (value) {
                setThreadSelection({
                  fromInitial: initialThreadId,
                  selected: value,
                  manual: value,
                });
              }
            }}
          >
            <SelectTrigger aria-label={gt`Recent sessions`} size="compact" className="w-72">
              <SelectValue>
                {activeThread?.title || effectiveThreadId || gt`Pick a session`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              {threads.slice(0, 40).map((thread) => (
                <SelectItem key={thread.id} value={thread.id}>
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-xs">{thread.title || thread.id}</span>
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {thread.id}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}

        <form
          className="flex min-w-60 flex-1 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = manualThreadId.trim();
            if (trimmed) {
              setThreadSelection({
                fromInitial: initialThreadId,
                selected: trimmed,
                manual: trimmed,
              });
            }
          }}
        >
          <Input
            size="compact"
            font="mono"
            value={manualThreadId}
            onChange={(event) =>
              setThreadSelection({
                fromInitial: initialThreadId,
                selected: selectedThreadId,
                manual: event.target.value,
              })
            }
            placeholder={gt`Enter thread / session ID…`}
            aria-label={gt`Session ID`}
          />
          <Button type="submit" size="sm" variant="outline">
            <T>Inspect</T>
          </Button>
        </form>
      </div>

      {!effectiveThreadId ? (
        <p className="text-sm text-muted-foreground">
          <T>Select a recent session or enter a thread ID to load its telemetry timeline.</T>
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
                {formatTelemetryUsd(timeline.data.cost.totalUsd)}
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
                {gt`${{ tools: formatCount(timeline.data.summary.tools.length, locale) }} distinct tools`}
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
            <section className="grid gap-4 md:grid-cols-2">
              {timeline.data.cost.assumptions.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-xl border border-border/70 p-3.5">
                  <h3 className="text-xs font-medium text-foreground">
                    <T>Pricing assumptions</T>
                  </h3>
                  <ul className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                    {timeline.data.cost.assumptions.map((assumption) => (
                      <li key={assumption.code} className="flex items-start justify-between gap-2">
                        <span>{assumption.detail}</span>
                        <Badge variant="info" size="sm">
                          {assumption.count}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {timeline.data.cost.issues.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning/5 p-3.5">
                  <h3 className="text-xs font-medium text-foreground">
                    <T>Pricing issues</T>
                  </h3>
                  <ul className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                    {timeline.data.cost.issues.slice(0, 10).map((issue) => (
                      <li
                        key={`${issue.code}-${issue.rowId}`}
                        className="flex items-start justify-between gap-2"
                      >
                        <span className="min-w-0">
                          <span className="font-mono text-foreground">{issue.modelId}</span>:{" "}
                          {issue.detail}
                        </span>
                        <Badge variant="warning" size="sm">
                          {issue.code}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-medium text-foreground">
              <T>Correlated action stages</T>
            </h2>
            {displayedActions.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No actions recorded for this session.</T>
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-xs text-muted-foreground">
                      <th className="py-2 pr-3 pl-2 font-normal">
                        <T>Seq</T>
                      </th>
                      <th className="py-2 pr-3 font-normal">
                        <T>Tool</T>
                      </th>
                      <th className="py-2 pr-3 font-normal">
                        <T>Status</T>
                      </th>
                      <th className="py-2 pr-3 font-normal">
                        <T>Preview</T>
                      </th>
                      <th className="py-2 pr-3 text-right font-normal">
                        <T>Duration</T>
                      </th>
                      <th className="py-2 pr-2 text-right font-normal">
                        <T>Exit</T>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedActions.map((action) => (
                      <tr
                        key={action.id}
                        className="border-b border-border/50 transition-colors hover:bg-muted/50"
                      >
                        <td className="py-2 pr-3 pl-2 font-mono text-2xs text-muted-foreground tabular-nums">
                          {action.startSequence}-{action.endSequence}
                        </td>
                        <td className="py-2 pr-3">
                          <button
                            type="button"
                            onClick={() => setSelectedActionId(action.id)}
                            className="flex items-center gap-1.5 font-mono text-xs font-medium text-foreground hover:underline"
                          >
                            <span>{action.toolName}</span>
                            <ChevronRightIcon
                              className="size-3 text-muted-foreground"
                              aria-hidden
                            />
                          </button>
                        </td>
                        <td className="py-2 pr-3">
                          <Badge variant={telemetryStatusVariant(action.status)} size="sm">
                            {action.status}
                          </Badge>
                        </td>
                        <td className="max-w-md py-2 pr-3">
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {action.inputPreview ?? action.outputPreview ?? "-"}
                          </p>
                        </td>
                        <td className="py-2 pr-3 text-right font-mono text-xs text-muted-foreground tabular-nums">
                          {formatTelemetryDuration(action.durationMs)}
                        </td>
                        <td
                          className={cn(
                            "py-2 pr-2 text-right font-mono text-xs tabular-nums",
                            action.exitCode !== null && action.exitCode !== 0
                              ? "text-destructive"
                              : "text-muted-foreground",
                          )}
                        >
                          {action.exitCode ?? "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {timeline.data.hasMore ? (
              <div className="flex justify-center pt-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={timeline.isPending}
                  onClick={handleLoadMore}
                >
                  {timeline.isPending ? <T>Loading…</T> : <T>Load more</T>}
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
  );
}
