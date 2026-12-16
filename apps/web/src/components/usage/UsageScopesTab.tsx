import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@harpia/client-runtime/environment";
import { thrownErrorMessage } from "@harpia/client-runtime/errors";
import { squashAtomCommandFailure } from "@harpia/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  TelemetryScopeSummary,
} from "@harpia/contracts";
import { formatCount } from "@harpia/shared/usageFormat";
import { Atom } from "effect/reactivity";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  BotIcon,
  DownloadIcon,
  FolderIcon,
  LockIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useImperativeHandle, useState, type Ref } from "react";

import { resolveAssetUrl } from "../../assets/assetUrls";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { cn } from "../../lib/utils";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { readPreparedConnection } from "../../state/session";
import {
  buildHarnessAnalystPrompt,
  downloadSignedAtelUrl,
  formatTelemetryUsd,
  useCreateTelemetryScope,
  useExportTelemetryAtel,
  useTelemetryListScopes,
  useTelemetryOverrides,
  useTelemetryScopeReport,
} from "../../state/telemetry";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { TelemetryUnsupportedBanner, telemetryStatusVariant } from "./UsageActionsTab";
import {
  buildDefaultScopeName,
  buildProjectNameMap,
  buildTelemetrySessionList,
  formatCompactRelativeTime,
} from "./usageSessions.logic";

const EMPTY_THREADS_ATOM = Atom.make<readonly OrchestrationV2ThreadShell[]>([]).pipe(
  Atom.withLabel("web-telemetry:scopes-empty-threads"),
);

type ScopeSelectionMode = "all" | "active" | "project" | "pick";

export function UsageScopesTab({
  environmentId,
  environmentLabel,
  refreshRef,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly refreshRef?: Ref<{ readonly refresh: () => void }>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const scopesQuery = useTelemetryListScopes(environmentId);
  const telemetryOverrides = useTelemetryOverrides();
  const createScope = useCreateTelemetryScope();
  const exportAtel = useExportTelemetryAtel();
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const handleNewThread = useNewThreadHandler();
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const threads = useAtomValue(
    environmentId !== null
      ? environmentThreadShells.environmentThreadsAtom(environmentId)
      : EMPTY_THREADS_ATOM,
  );

  const [selectedScopeId, setSelectedScopeId] = useState<string | null>(null);
  const [selectionMode, setSelectionMode] = useState<ScopeSelectionMode>("all");
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [pickedSessionIds, setPickedSessionIds] = useState<readonly string[]>([]);
  const [sessionSearchQuery, setSessionSearchQuery] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [descriptionInput, setDescriptionInput] = useState("");
  const [collectOutcomes, setCollectOutcomes] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isLaunchingAnalyst, setIsLaunchingAnalyst] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const envProjects = allProjects.filter((project) => project.environmentId === environmentId);
  const projectNames = buildProjectNameMap(allProjects, environmentId);
  const allSessions = buildTelemetrySessionList(threads, projectNames, "");
  const filteredSessions = buildTelemetrySessionList(threads, projectNames, sessionSearchQuery);
  const effectiveProjectId = selectedProjectId || envProjects[0]?.id || "";

  const scopes: readonly TelemetryScopeSummary[] = scopesQuery.data?.scopes ?? [];
  const activeScope =
    scopes.find((item) => item.id === selectedScopeId) ??
    (selectedScopeId === null ? (scopes[0] ?? null) : null);

  const reportQuery = useTelemetryScopeReport(
    environmentId,
    activeScope ? { nameOrId: activeScope.id } : null,
  );

  useImperativeHandle(refreshRef, () => ({
    refresh: () => {
      scopesQuery.refresh();
      reportQuery.refresh();
    },
  }));

  if (environmentId === null) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Connect an environment to save snapshots and run Harness Analyst.</T>
      </p>
    );
  }

  if (scopesQuery.status === "unsupported") {
    return <TelemetryUnsupportedBanner environmentLabel={environmentLabel} />;
  }

  const resolveSelectedSessionIds = (): readonly string[] | undefined => {
    if (selectionMode === "all") return undefined;
    if (selectionMode === "active") {
      return allSessions.active.map((item) => item.id);
    }
    if (selectionMode === "project") {
      if (!effectiveProjectId) return [];
      return allSessions.all
        .filter((item) => item.projectId === effectiveProjectId)
        .map((item) => item.id);
    }
    return pickedSessionIds;
  };

  const togglePickedSession = (id: string) => {
    setPickedSessionIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleCreateScope = async (event: React.FormEvent) => {
    event.preventDefault();
    const resolvedSessionIds = resolveSelectedSessionIds();
    if (selectionMode !== "all" && (!resolvedSessionIds || resolvedSessionIds.length === 0)) {
      setFormError(gt`Select at least one session for this snapshot.`);
      return;
    }

    const defaultPrefix =
      selectionMode === "project" && effectiveProjectId
        ? (projectNames.get(effectiveProjectId) ?? "project")
        : selectionMode === "active"
          ? "active"
          : "snapshot";
    const finalName = nameInput.trim() || buildDefaultScopeName(defaultPrefix);

    setFormError(null);
    setIsCreating(true);
    const result = await createScope({
      environmentId,
      input: {
        name: finalName,
        ...(descriptionInput.trim() ? { description: descriptionInput.trim() } : {}),
        ...(resolvedSessionIds && resolvedSessionIds.length > 0
          ? { sessionIds: resolvedSessionIds }
          : {}),
        collectThreadOutcomes: collectOutcomes,
      },
    });
    setIsCreating(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setFormError(thrownErrorMessage(error, m) ?? gt`Could not save snapshot.`);
      return;
    }
    setNameInput("");
    setDescriptionInput("");
    setPickedSessionIds([]);
    setSessionSearchQuery("");
    setSelectedScopeId(result.value.id);
    toastManager.add({
      type: "success",
      title: gt`Snapshot "${{ name: result.value.name }}" saved`,
    });
  };

  const handleExportAtel = async () => {
    setIsExporting(true);
    const result = await exportAtel({
      environmentId,
      input: activeScope !== null ? { scopeNameOrId: activeScope.id } : {},
    });
    setIsExporting(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not export .atel file`,
        description: thrownErrorMessage(error, m) ?? gt`Export failed.`,
      });
      return;
    }
    const prepared = readPreparedConnection(environmentId);
    const httpBaseUrl = prepared?.httpBaseUrl ?? window.location.origin;
    const downloadUrl = resolveAssetUrl(result.value.relativeUrl, httpBaseUrl);
    if (downloadUrl) {
      downloadSignedAtelUrl(downloadUrl, result.value.filename);
    }
    toastManager.add({
      type: "success",
      title: gt`Exported ${{ filename: result.value.filename }}`,
      description: gt`${{ actions: result.value.counts.actions }} actions · sha256 ${{ hash: result.value.sha256.slice(0, 12) }}`,
    });
  };

  const handleLaunchHarnessAnalyst = async () => {
    setIsLaunchingAnalyst(true);
    try {
      let targetScope = activeScope;
      if (targetScope === null) {
        const resolvedSessionIds = resolveSelectedSessionIds();
        const created = await createScope({
          environmentId,
          input: {
            name: buildDefaultScopeName("harness-analysis"),
            description: gt`Saved automatically for Harness Analyst session.`,
            ...(resolvedSessionIds && resolvedSessionIds.length > 0
              ? { sessionIds: resolvedSessionIds }
              : {}),
            collectThreadOutcomes: true,
          },
        });
        if (created._tag === "Failure") {
          const error = squashAtomCommandFailure(created);
          toastManager.add({
            type: "error",
            title: gt`Could not prepare snapshot for Harness Analyst`,
            description: thrownErrorMessage(error, m) ?? gt`Snapshot creation failed.`,
          });
          setIsLaunchingAnalyst(false);
          return;
        }
        targetScope = created.value;
        setSelectedScopeId(created.value.id);
      }

      const prompt = buildHarnessAnalystPrompt(targetScope);
      if (telemetryOverrides?.launchHarnessAnalyst) {
        await telemetryOverrides.launchHarnessAnalyst({
          environmentId,
          scope: targetScope,
          prompt,
        });
        setIsLaunchingAnalyst(false);
        return;
      }

      let projectRef = null as ReturnType<typeof scopeProjectRef> | null;
      const scratch = await openScratch({ environmentId, input: {} });
      if (scratch._tag === "Success") {
        projectRef = scopeProjectRef(scratch.value.environmentId, scratch.value.id);
      } else {
        const fallbackProject = allProjects.find(
          (project) => project.environmentId === environmentId,
        );
        if (fallbackProject) {
          projectRef = scopeProjectRef(fallbackProject.environmentId, fallbackProject.id);
        }
      }

      if (projectRef === null) {
        toastManager.add({
          type: "error",
          title: gt`Could not launch Harness Analyst`,
          description: gt`No project or scratch workspace is available on this environment.`,
        });
        setIsLaunchingAnalyst(false);
        return;
      }

      await handleNewThread(projectRef, { prompt });
      setIsLaunchingAnalyst(false);
    } catch (error) {
      setIsLaunchingAnalyst(false);
      toastManager.add({
        type: "error",
        title: gt`Could not launch Harness Analyst`,
        description:
          error instanceof Error ? error.message : gt`Harpia could not open a new thread.`,
      });
    }
  };

  const pickedSessionItems = pickedSessionIds
    .map((id) => allSessions.all.find((item) => item.id === id))
    .filter((item): item is NonNullable<typeof item> => item !== undefined);

  const selectionSummaryCount =
    selectionMode === "all"
      ? allSessions.all.length
      : selectionMode === "active"
        ? allSessions.active.length
        : selectionMode === "project"
          ? allSessions.all.filter((item) => item.projectId === effectiveProjectId).length
          : pickedSessionIds.length;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/20 p-4">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-medium text-foreground">
            <T>Telemetry snapshots</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>
              Save a snapshot of selected sessions to measure cost per PR or issue, export scrubbed
              .atel archives, or launch an AI Harness Analyst.
            </T>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isExporting}
            onClick={handleExportAtel}
          >
            <DownloadIcon className="size-3.5" aria-hidden />
            <T>Export .atel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={isLaunchingAnalyst}
            onClick={handleLaunchHarnessAnalyst}
          >
            <BotIcon className="size-3.5" aria-hidden />
            <T>Harness Analyst</T>
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <form
            onSubmit={handleCreateScope}
            className="flex flex-col gap-3 rounded-xl border border-border/70 bg-muted/15 p-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                <T>New snapshot</T>
              </span>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {gt`${{ count: selectionSummaryCount }} sessions`}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {(
                [
                  { value: "all", label: gt`All` },
                  { value: "active", label: gt`Current` },
                  { value: "project", label: gt`Project` },
                  { value: "pick", label: gt`Pick` },
                ] as const
              ).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => {
                    setSelectionMode(option.value);
                    setFormError(null);
                  }}
                  className={cn(
                    "rounded-md border px-2 py-1.5 text-xs font-medium transition-colors",
                    selectionMode === option.value
                      ? "border-primary/60 bg-primary/15 text-foreground"
                      : "border-border/70 bg-background/50 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>

            {selectionMode === "project" ? (
              envProjects.length > 0 ? (
                <Select
                  value={effectiveProjectId}
                  onValueChange={(value) => {
                    if (value) setSelectedProjectId(value);
                  }}
                >
                  <SelectTrigger aria-label={gt`Project`} size="compact" className="w-full">
                    <SelectValue>
                      {projectNames.get(effectiveProjectId) ?? gt`Choose a project`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start">
                    {envProjects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        <span className="inline-flex items-center gap-1.5 text-xs">
                          <FolderIcon className="size-3 text-muted-foreground" aria-hidden />
                          {project.title}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : (
                <p className="text-2xs text-muted-foreground">
                  <T>No projects available on this environment.</T>
                </p>
              )
            ) : null}

            {selectionMode === "pick" ? (
              <div className="flex flex-col gap-2">
                {pickedSessionItems.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {pickedSessionItems.map((item) => (
                      <Badge key={item.id} variant="outline" size="sm" className="max-w-full">
                        <span className="inline-flex min-w-0 items-center gap-1">
                          <span className="truncate">{item.title}</span>
                          <button
                            type="button"
                            onClick={() => togglePickedSession(item.id)}
                            aria-label={gt`Remove ${{ title: item.title }}`}
                            className="text-muted-foreground hover:text-foreground"
                          >
                            <XIcon className="size-3" aria-hidden />
                          </button>
                        </span>
                      </Badge>
                    ))}
                  </div>
                ) : null}

                <div className="flex items-center gap-1.5">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <Input
                    size="compact"
                    value={sessionSearchQuery}
                    onChange={(event) => setSessionSearchQuery(event.target.value)}
                    placeholder={gt`Search sessions by title…`}
                    aria-label={gt`Search sessions to include`}
                  />
                </div>

                <div className="flex max-h-44 flex-col gap-1 overflow-y-auto rounded-lg border border-border/60 bg-background/40 p-1.5">
                  {filteredSessions.all.length === 0 ? (
                    <p className="px-2 py-3 text-center text-2xs text-muted-foreground">
                      <T>No matching sessions.</T>
                    </p>
                  ) : (
                    filteredSessions.all.slice(0, 30).map((item) => {
                      const checked = pickedSessionIds.includes(item.id);
                      const relative = formatCompactRelativeTime(item.lastActivityMs);
                      return (
                        <label
                          key={item.id}
                          className={cn(
                            "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors",
                            checked ? "bg-primary/10 text-foreground" : "hover:bg-muted/50",
                          )}
                        >
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => togglePickedSession(item.id)}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{item.title}</span>
                            {item.projectName ? (
                              <span className="block truncate text-2xs text-muted-foreground">
                                {item.projectName}
                              </span>
                            ) : null}
                          </span>
                          {relative ? (
                            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                              {relative}
                            </span>
                          ) : null}
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            ) : null}

            <Input
              size="compact"
              value={nameInput}
              onChange={(event) => setNameInput(event.target.value)}
              placeholder={gt`Snapshot name (optional, auto-named if empty)`}
              aria-label={gt`Scope name`}
            />
            <Input
              size="compact"
              value={descriptionInput}
              onChange={(event) => setDescriptionInput(event.target.value)}
              placeholder={gt`Optional note`}
              aria-label={gt`Scope description`}
            />
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={collectOutcomes}
                onCheckedChange={(checked) => setCollectOutcomes(checked === true)}
              />
              <T>Include linked PR and issue outcomes</T>
            </label>
            {formError ? <p className="text-xs text-destructive-foreground">{formError}</p> : null}
            <Button type="submit" size="sm" variant="outline" disabled={isCreating}>
              <LockIcon className="size-3.5" aria-hidden />
              <T>Save snapshot</T>
            </Button>
          </form>

          <div className="flex flex-col gap-2">
            <h3 className="text-xs font-medium text-foreground">
              <T>Saved snapshots</T>
            </h3>
            {scopesQuery.status === "loading" && !scopesQuery.data ? (
              <Skeleton className="h-28 w-full" />
            ) : scopesQuery.status === "error" ? (
              <Alert variant="error">
                <AlertCircleIcon className="size-4" aria-hidden />
                <AlertTitle>
                  <T>Could not load snapshots</T>
                </AlertTitle>
                <AlertDescription>{scopesQuery.error}</AlertDescription>
              </Alert>
            ) : scopes.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 p-4 text-xs text-muted-foreground">
                <T>
                  No snapshots saved yet. Click Save snapshot above or click Harness Analyst to
                  analyze right away.
                </T>
              </p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {scopes.map((scope) => {
                  const selected = scope.id === activeScope?.id;
                  return (
                    <button
                      key={scope.id}
                      type="button"
                      onClick={() => setSelectedScopeId(scope.id)}
                      className={cn(
                        "flex flex-col gap-1 rounded-lg border p-3 text-left transition-colors",
                        selected
                          ? "border-primary/60 bg-primary/10"
                          : "border-border/70 hover:bg-muted/40",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium text-foreground">
                          {scope.name}
                        </span>
                        <Badge variant="outline" size="sm">
                          {gt`seq ≤ ${{ seq: scope.throughSequence }}`}
                        </Badge>
                      </div>
                      {scope.description ? (
                        <p className="line-clamp-2 text-2xs text-muted-foreground">
                          {scope.description}
                        </p>
                      ) : null}
                      <span className="text-2xs text-muted-foreground tabular-nums">
                        {scope.sessionIds.length > 0
                          ? gt`${{ sessions: scope.sessionIds.length }} sessions`
                          : gt`All sessions`}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          {!activeScope ? (
            <div className="flex flex-col gap-4 rounded-xl border border-dashed border-border/70 bg-muted/10 p-6">
              <div className="flex flex-col gap-1">
                <h3 className="text-sm font-medium text-foreground">
                  <T>How telemetry snapshots work</T>
                </h3>
                <p className="text-xs text-muted-foreground">
                  <T>
                    A snapshot locks a fixed set of sessions at the current event sequence so
                    follow-up reviews never contaminate the numbers.
                  </T>
                </p>
              </div>
              <ol className="flex flex-col gap-2.5 text-xs text-muted-foreground">
                <li className="flex items-start gap-2.5">
                  <Badge variant="outline" size="sm">
                    1
                  </Badge>
                  <span>
                    <T>
                      Choose All, Current sessions, a Project, or Pick specific sessions by title on
                      the left.
                    </T>
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <Badge variant="outline" size="sm">
                    2
                  </Badge>
                  <span>
                    <T>
                      Click Save snapshot to compute exact cost per accepted PR or issue and inspect
                      outcomes here.
                    </T>
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <Badge variant="outline" size="sm">
                    3
                  </Badge>
                  <span>
                    <T>
                      Click Harness Analyst to open an AI chat pre-loaded with your snapshot to find
                      repeated failures, slow tools, and candidate skills.
                    </T>
                  </span>
                </li>
              </ol>
            </div>
          ) : reportQuery.status === "loading" && !reportQuery.data ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-44 w-full" />
            </div>
          ) : reportQuery.status === "error" ? (
            <Alert variant="error">
              <AlertCircleIcon className="size-4" aria-hidden />
              <AlertTitle>
                <T>Could not load snapshot report</T>
              </AlertTitle>
              <AlertDescription>{reportQuery.error}</AlertDescription>
            </Alert>
          ) : reportQuery.data ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">
                    {reportQuery.data.scope.name}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {gt`Locked at sequence ${{ seq: reportQuery.data.scope.throughSequence }}`}
                  </p>
                </div>
                <Badge variant="outline" size="sm">
                  {gt`Catalog ${{ version: reportQuery.data.report.cost.pricingCatalogVersion }}`}
                </Badge>
              </div>

              <section className="grid grid-cols-2 gap-4 rounded-xl border border-border/70 bg-muted/20 p-4 sm:grid-cols-4">
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs text-muted-foreground">
                    <T>Total cost</T>
                  </span>
                  <span className="text-lg font-semibold text-foreground tabular-nums">
                    {reportQuery.data.report.cost.coverage.totalRows > 0 &&
                    reportQuery.data.report.cost.coverage.pricedCount === 0 ? (
                      <T>Unpriced</T>
                    ) : (
                      formatTelemetryUsd(reportQuery.data.report.cost.totalUsd)
                    )}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs text-muted-foreground">
                    <T>Cost per outcome</T>
                  </span>
                  <span className="text-lg font-semibold text-foreground tabular-nums">
                    {formatTelemetryUsd(reportQuery.data.report.costPerAcceptedOutcomeUsd)}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs text-muted-foreground">
                    <T>Accepted outcomes</T>
                  </span>
                  <span className="text-lg font-semibold text-foreground tabular-nums">
                    {formatCount(reportQuery.data.report.acceptedCount, locale)}/
                    {formatCount(reportQuery.data.report.totalOutcomes, locale)}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs text-muted-foreground">
                    <T>Coverage</T>
                  </span>
                  <span className="text-lg font-semibold text-foreground tabular-nums">
                    {reportQuery.data.report.cost.coverage.pricedCount}/
                    {reportQuery.data.report.cost.coverage.totalRows}
                  </span>
                </div>
              </section>

              <section className="flex flex-col gap-2">
                <h4 className="text-xs font-medium text-foreground">
                  <T>Linked outcomes</T>
                </h4>
                {reportQuery.data.scope.outcomes.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>No pull requests or issues recorded in this snapshot.</T>
                  </p>
                ) : (
                  <div className="divide-y divide-border/60 rounded-xl border border-border/70">
                    {reportQuery.data.scope.outcomes.map((outcome) => (
                      <div
                        key={outcome.outcomeId}
                        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
                      >
                        <div className="flex items-center gap-2">
                          <Badge variant={telemetryStatusVariant(outcome.acceptedStatus)} size="sm">
                            {outcome.acceptedStatus}
                          </Badge>
                          <Badge variant="outline" size="sm">
                            {outcome.outcomeKind}
                          </Badge>
                          <span className="text-foreground">
                            {outcome.externalRef ?? outcome.outcomeId}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
