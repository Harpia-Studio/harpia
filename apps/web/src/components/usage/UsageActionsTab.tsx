import {
  TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES,
  type EnvironmentId,
  type TelemetryActionSummary,
  type TelemetryActionsSearchInput,
} from "@harpia/contracts";
import { T, useGT, Var } from "gt-react";
import { AlertCircleIcon, ChevronRightIcon, SearchIcon } from "lucide-react";
import { useImperativeHandle, useState, type Ref } from "react";

import { cn } from "../../lib/utils";
import {
  formatTelemetryDuration,
  useTelemetryActionDetail,
  useTelemetrySearchActions,
} from "../../state/telemetry";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Skeleton } from "../ui/skeleton";

const PAGE_LIMIT = 50;
const EXPANDED_OUTPUT_LIMIT_BYTES = 65_536;

export function TelemetryUnsupportedBanner({
  environmentLabel,
}: {
  readonly environmentLabel: string | null;
}) {
  return (
    <Alert variant="warning">
      <AlertCircleIcon className="size-4" aria-hidden />
      <AlertTitle>
        <T>Agent telemetry is not available on this server</T>
      </AlertTitle>
      <AlertDescription>
        <p>
          {environmentLabel ? (
            <T>
              The connected server for <Var>{environmentLabel}</Var> does not expose the telemetry
              RPC methods yet (METHOD_NOT_FOUND). Update the server to inspect actions, session
              timelines, and frozen scopes.
            </T>
          ) : (
            <T>
              The connected server does not expose the telemetry RPC methods yet (METHOD_NOT_FOUND).
              Update the server to inspect actions, session timelines, and frozen scopes.
            </T>
          )}
        </p>
      </AlertDescription>
    </Alert>
  );
}

export function telemetryStatusVariant(
  status: string,
): "success" | "error" | "warning" | "info" | "secondary" {
  switch (status) {
    case "completed":
    case "ok":
    case "accepted":
      return "success";
    case "failed":
    case "error":
    case "rejected":
      return "error";
    case "running":
    case "pending":
      return "info";
    case "cancelled":
    case "aborted":
      return "warning";
    default:
      return "secondary";
  }
}

export function TelemetryActionDetailSheet({
  environmentId,
  actionId,
  onClose,
  onInspectSession,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly actionId: string | null;
  readonly onClose: () => void;
  readonly onInspectSession?: (threadId: string) => void;
}) {
  const gt = useGT();
  const [limitState, setLimitState] = useState<{
    readonly actionId: string | null;
    readonly bytes: number;
  }>({
    actionId,
    bytes: TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES,
  });
  const outputLimitBytes =
    limitState.actionId === actionId ? limitState.bytes : TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES;

  const detail = useTelemetryActionDetail(
    environmentId,
    actionId !== null
      ? {
          actionId,
          includeInput: true,
          includeOutput: true,
          outputLimitBytes,
        }
      : null,
  );

  return (
    <Sheet open={actionId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetPopup side="right" className="max-w-xl">
        <SheetHeader>
          <SheetTitle>
            <span className="font-mono text-base">
              {detail.data?.toolName ?? actionId ?? gt`Action detail`}
            </span>
          </SheetTitle>
          <SheetDescription>
            {detail.data ? (
              <span className="flex flex-wrap items-center gap-2">
                <Badge variant={telemetryStatusVariant(detail.data.status)} size="sm">
                  {detail.data.status}
                </Badge>
                <span>{detail.data.providerKind}</span>
                <span>{formatTelemetryDuration(detail.data.durationMs)}</span>
                {detail.data.exitCode !== null ? (
                  <span className="font-mono">{gt`exit ${{ code: detail.data.exitCode }}`}</span>
                ) : null}
              </span>
            ) : (
              <T>Loading scrubbed action payload and stage timeline.</T>
            )}
          </SheetDescription>
        </SheetHeader>

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-5 p-6">
            {detail.status === "loading" ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-5 w-40" />
                <Skeleton className="h-24 w-full" />
                <Skeleton className="h-32 w-full" />
              </div>
            ) : detail.status === "unsupported" ? (
              <TelemetryUnsupportedBanner environmentLabel={null} />
            ) : detail.status === "error" ? (
              <Alert variant="error">
                <AlertCircleIcon className="size-4" aria-hidden />
                <AlertTitle>
                  <T>Could not load action detail</T>
                </AlertTitle>
                <AlertDescription>{detail.error}</AlertDescription>
              </Alert>
            ) : detail.data ? (
              <>
                <dl className="grid grid-cols-2 gap-3 text-xs">
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">
                      <T>Action ID</T>
                    </dt>
                    <dd className="truncate font-mono text-foreground">{detail.data.id}</dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">
                      <T>Session / Thread</T>
                    </dt>
                    <dd className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-foreground">
                        {detail.data.threadId}
                      </span>
                      {onInspectSession ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            const tid = detail.data!.threadId;
                            onClose();
                            onInspectSession(tid);
                          }}
                        >
                          <T>Timeline</T>
                        </Button>
                      ) : null}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">
                      <T>Sequences</T>
                    </dt>
                    <dd className="font-mono text-foreground tabular-nums">
                      {detail.data.startSequence} -&gt; {detail.data.endSequence}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-muted-foreground">
                      <T>Run / Turn</T>
                    </dt>
                    <dd className="truncate font-mono text-foreground">
                      {detail.data.runId ?? "-"} / {detail.data.turnId ?? "-"}
                    </dd>
                  </div>
                </dl>

                {detail.data.stages.length > 0 ? (
                  <section className="flex flex-col gap-2">
                    <h3 className="text-xs font-medium text-foreground">
                      <T>Correlated stages</T>
                    </h3>
                    <ol className="flex flex-col gap-1.5 border-s border-border ps-3">
                      {detail.data.stages.map((stage) => (
                        <li
                          key={`${stage.stage}-${stage.sequence}-${stage.eventId}`}
                          className="flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="flex items-center gap-2">
                            <Badge variant="outline" size="sm">
                              {stage.stage}
                            </Badge>
                            <span className="text-muted-foreground">{stage.status}</span>
                          </span>
                          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                            seq {stage.sequence}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </section>
                ) : null}

                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-medium text-foreground">
                      <T>Input</T>
                    </h3>
                    {detail.data.input ? (
                      <div className="flex items-center gap-1.5">
                        {detail.data.input.redactedCount > 0 ? (
                          <Badge variant="warning" size="sm">
                            {gt`${{ count: detail.data.input.redactedCount }} redacted`}
                          </Badge>
                        ) : null}
                        {detail.data.input.truncated ? (
                          <Badge variant="secondary" size="sm">
                            <T>Truncated</T>
                          </Badge>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <pre className="max-h-56 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
                    {detail.data.input?.text ?? gt`No input payload recorded.`}
                  </pre>
                </section>

                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-medium text-foreground">
                      <T>Output</T>
                    </h3>
                    {detail.data.output ? (
                      <div className="flex items-center gap-1.5">
                        {detail.data.output.redactedCount > 0 ? (
                          <Badge variant="warning" size="sm">
                            {gt`${{ count: detail.data.output.redactedCount }} redacted`}
                          </Badge>
                        ) : null}
                        {detail.data.output.truncated ? (
                          <>
                            <Badge variant="secondary" size="sm">
                              {gt`${{ shown: detail.data.output.finalBytes }}/${{ total: detail.data.output.originalBytes }} B`}
                            </Badge>
                            {outputLimitBytes < EXPANDED_OUTPUT_LIMIT_BYTES ? (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() =>
                                  setLimitState({ actionId, bytes: EXPANDED_OUTPUT_LIMIT_BYTES })
                                }
                              >
                                <T>Load more</T>
                              </Button>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <pre className="max-h-72 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
                    {detail.data.output?.text ?? gt`No output payload recorded.`}
                  </pre>
                </section>
              </>
            ) : null}
          </div>
        </ScrollArea>
      </SheetPopup>
    </Sheet>
  );
}

const STATUS_FILTER_OPTIONS = [
  "all",
  "completed",
  "failed",
  "running",
  "pending",
  "waiting",
  "cancelled",
] as const;

export function UsageActionsTab({
  environmentId,
  environmentLabel,
  onInspectSession,
  refreshRef,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly onInspectSession: (threadId: string) => void;
  readonly refreshRef?: Ref<{ readonly refresh: () => void }>;
}) {
  const gt = useGT();
  const [queryInput, setQueryInput] = useState("");
  const [toolFilter, setToolFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [pagination, setPagination] = useState<{
    readonly filterKey: string;
    readonly afterSequence: number | undefined;
    readonly accumulated: readonly TelemetryActionSummary[];
  }>({
    filterKey: "",
    afterSequence: undefined,
    accumulated: [],
  });
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);

  const trimmedQuery = queryInput.trim();
  const trimmedTool = toolFilter.trim();

  const filterKey = `${environmentId ?? ""}|${trimmedQuery}|${trimmedTool}|${statusFilter}`;
  const afterSequence = pagination.filterKey === filterKey ? pagination.afterSequence : undefined;
  const accumulated = pagination.filterKey === filterKey ? pagination.accumulated : [];

  const searchInput: TelemetryActionsSearchInput = {
    ...(trimmedQuery ? { query: trimmedQuery } : {}),
    ...(trimmedTool ? { toolName: trimmedTool } : {}),
    ...(statusFilter !== "all" ? { status: statusFilter } : {}),
    ...(afterSequence !== undefined ? { afterSequence } : {}),
    limit: PAGE_LIMIT,
  };

  const search = useTelemetrySearchActions(environmentId, searchInput);

  useImperativeHandle(refreshRef, () => ({
    refresh: () => {
      search.refresh();
    },
  }));

  // Merge current page into accumulated items when cursor pagination advances.
  const displayedItems: readonly TelemetryActionSummary[] = (() => {
    if (afterSequence === undefined) {
      return search.data?.items ?? [];
    }
    if (!search.data) return accumulated;
    const seen = new Set(accumulated.map((item) => item.id));
    const merged = [...accumulated];
    for (const item of search.data.items) {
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
        <T>Connect an environment to inspect agent actions.</T>
      </p>
    );
  }

  if (search.status === "unsupported") {
    return <TelemetryUnsupportedBanner environmentLabel={environmentLabel} />;
  }

  const handleLoadMore = () => {
    if (!search.data?.hasMore || search.data.nextAfterSequence === null) return;
    setPagination({
      filterKey,
      accumulated: displayedItems,
      afterSequence: search.data.nextAfterSequence,
    });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Input
            type="search"
            size="compact"
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
            placeholder={gt`Search tool names, inputs, outputs…`}
            aria-label={gt`Search actions`}
          />
        </div>
        <div className="w-44">
          <Input
            size="compact"
            value={toolFilter}
            onChange={(event) => setToolFilter(event.target.value)}
            placeholder={gt`Filter tool name…`}
            aria-label={gt`Filter by tool name`}
          />
        </div>
        <Select
          value={statusFilter}
          onValueChange={(value) => {
            if (value) setStatusFilter(value);
          }}
        >
          <SelectTrigger aria-label={gt`Filter by status`} size="compact" className="w-36">
            <SelectValue>{statusFilter === "all" ? gt`All statuses` : statusFilter}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end">
            {STATUS_FILTER_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {option === "all" ? gt`All statuses` : option}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {search.data ? (
          <Badge variant="outline" size="sm">
            {search.data.ftsAvailable ? gt`FTS5` : gt`LIKE`}
          </Badge>
        ) : null}
      </div>

      {search.status === "error" ? (
        <Alert variant="error">
          <AlertCircleIcon className="size-4" aria-hidden />
          <AlertTitle>
            <T>Could not search actions</T>
          </AlertTitle>
          <AlertDescription>{search.error}</AlertDescription>
        </Alert>
      ) : null}

      {search.status === "loading" && displayedItems.length === 0 ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : displayedItems.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border py-12 text-center text-sm text-muted-foreground">
          <SearchIcon className="size-5 opacity-60" aria-hidden />
          <p>
            <T>No actions matched the current filters.</T>
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 pl-2 font-normal">
                  <T>Tool</T>
                </th>
                <th className="py-2 pr-3 font-normal">
                  <T>Status</T>
                </th>
                <th className="py-2 pr-3 font-normal">
                  <T>Preview</T>
                </th>
                <th className="hidden py-2 pr-3 font-normal md:table-cell">
                  <T>Session</T>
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
              {displayedItems.map((action) => (
                <tr
                  key={action.id}
                  className="border-b border-border/50 transition-colors hover:bg-muted/50"
                >
                  <td className="py-2.5 pr-3 pl-2">
                    <button
                      type="button"
                      onClick={() => setSelectedActionId(action.id)}
                      className="flex items-center gap-1.5 text-left font-mono text-xs font-medium text-foreground hover:underline"
                    >
                      <span>{action.toolName}</span>
                      <ChevronRightIcon className="size-3 text-muted-foreground" aria-hidden />
                    </button>
                    <div className="text-2xs text-muted-foreground">
                      {action.providerKind} · {gt`${{ count: action.stageCount }} stages`}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3 whitespace-nowrap">
                    <Badge variant={telemetryStatusVariant(action.status)} size="sm">
                      {action.status}
                    </Badge>
                  </td>
                  <td className="max-w-md py-2.5 pr-3">
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {action.inputPreview ?? action.outputPreview ?? "-"}
                    </p>
                  </td>
                  <td className="hidden py-2.5 pr-3 md:table-cell">
                    <button
                      type="button"
                      onClick={() => onInspectSession(action.threadId)}
                      className="max-w-36 truncate font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
                    >
                      {action.threadId}
                    </button>
                  </td>
                  <td className="py-2.5 pr-3 text-right font-mono text-xs text-muted-foreground tabular-nums">
                    {formatTelemetryDuration(action.durationMs)}
                  </td>
                  <td
                    className={cn(
                      "py-2.5 pr-2 text-right font-mono text-xs tabular-nums",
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

      {search.data?.hasMore ? (
        <div className="flex justify-center pt-1">
          <Button size="sm" variant="outline" disabled={search.isPending} onClick={handleLoadMore}>
            {search.isPending ? <T>Loading…</T> : <T>Load more</T>}
          </Button>
        </div>
      ) : null}

      <TelemetryActionDetailSheet
        environmentId={environmentId}
        actionId={selectedActionId}
        onClose={() => setSelectedActionId(null)}
        onInspectSession={onInspectSession}
      />
    </div>
  );
}
