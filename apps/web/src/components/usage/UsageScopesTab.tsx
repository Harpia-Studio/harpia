import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@harpia/client-runtime/environment";
import { thrownErrorMessage } from "@harpia/client-runtime/errors";
import { squashAtomCommandFailure } from "@harpia/client-runtime/state/runtime";
import type { EnvironmentId, TelemetryScopeSummary } from "@harpia/contracts";
import { formatCount } from "@harpia/shared/usageFormat";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { AlertCircleIcon, BotIcon, DownloadIcon, LockIcon } from "lucide-react";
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
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { TelemetryUnsupportedBanner, telemetryStatusVariant } from "./UsageActionsTab";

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

  const [selectedScopeId, setSelectedScopeId] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [descriptionInput, setDescriptionInput] = useState("");
  const [sessionFilterInput, setSessionFilterInput] = useState("");
  const [collectOutcomes, setCollectOutcomes] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isLaunchingAnalyst, setIsLaunchingAnalyst] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const scopes = scopesQuery.data?.scopes ?? [];
  const activeScope: TelemetryScopeSummary | null =
    scopes.find((scope) => scope.id === selectedScopeId) ?? scopes[0] ?? null;

  const scopeReport = useTelemetryScopeReport(
    environmentId,
    activeScope !== null ? { nameOrId: activeScope.id } : null,
  );

  useImperativeHandle(refreshRef, () => ({
    refresh: () => {
      scopesQuery.refresh();
      scopeReport.refresh();
    },
  }));

  if (environmentId === null) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Connect an environment to manage frozen telemetry scopes.</T>
      </p>
    );
  }

  if (scopesQuery.status === "unsupported") {
    return <TelemetryUnsupportedBanner environmentLabel={environmentLabel} />;
  }

  const handleCreateScope = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedName = nameInput.trim();
    if (!trimmedName) {
      setFormError(gt`Scope name is required.`);
      return;
    }
    setFormError(null);
    setIsCreating(true);
    const sessionIds = sessionFilterInput
      .split(/[,\s]+/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const result = await createScope({
      environmentId,
      input: {
        name: trimmedName,
        ...(descriptionInput.trim() ? { description: descriptionInput.trim() } : {}),
        ...(sessionIds.length > 0 ? { sessionIds } : {}),
        collectThreadOutcomes: collectOutcomes,
      },
    });
    setIsCreating(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setFormError(thrownErrorMessage(error, m) ?? gt`Could not create scope.`);
      return;
    }
    setNameInput("");
    setDescriptionInput("");
    setSessionFilterInput("");
    setSelectedScopeId(result.value.id);
    toastManager.add({
      type: "success",
      title: gt`Scope "${{ name: result.value.name }}" frozen at sequence ${{ seq: result.value.throughSequence }}`,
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
    const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
    const downloadUrl = httpBaseUrl
      ? resolveAssetUrl(httpBaseUrl, result.value.relativeUrl)
      : result.value.relativeUrl;
    if (!downloadUrl) {
      toastManager.add({
        type: "error",
        title: gt`Could not export .atel file`,
        description: gt`Reconnect to the environment and try again.`,
      });
      return;
    }
    downloadSignedAtelUrl(downloadUrl, result.value.filename);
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
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const created = await createScope({
          environmentId,
          input: {
            name: `harness-analysis-${stamp}`,
            description: gt`Frozen automatically for Harness Analyst session.`,
            collectThreadOutcomes: true,
          },
        });
        if (created._tag === "Failure") {
          const error = squashAtomCommandFailure(created);
          toastManager.add({
            type: "error",
            title: gt`Could not freeze scope for Harness Analyst`,
            description: thrownErrorMessage(error, m) ?? gt`Scope creation failed.`,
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

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/20 p-4">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-medium text-foreground">
            <T>Immutable telemetry scopes</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>
              Freeze a reproducible watermark over sessions and outcomes, export scrubbed .atel
              archives, or launch a grounded Harness Analyst chat.
            </T>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={isExporting}
            onClick={() => void handleExportAtel()}
          >
            <DownloadIcon className="size-3.5" aria-hidden />
            {isExporting ? <T>Exporting…</T> : <T>Export .atel</T>}
          </Button>
          <Button
            size="sm"
            variant="default"
            disabled={isLaunchingAnalyst}
            onClick={() => void handleLaunchHarnessAnalyst()}
          >
            <BotIcon className="size-3.5" aria-hidden />
            {isLaunchingAnalyst ? <T>Launching…</T> : <T>Harness Analyst</T>}
          </Button>
        </div>
      </div>

      <section className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <form
            onSubmit={(event) => void handleCreateScope(event)}
            className="flex flex-col gap-3 rounded-xl border border-border/70 p-4"
          >
            <h3 className="text-xs font-medium text-foreground">
              <T>Freeze new scope</T>
            </h3>
            <Input
              size="compact"
              value={nameInput}
              onChange={(event) => setNameInput(event.target.value)}
              placeholder={gt`Scope name (e.g. sprint-14-baseline)`}
              aria-label={gt`Scope name`}
            />
            <Input
              size="compact"
              value={descriptionInput}
              onChange={(event) => setDescriptionInput(event.target.value)}
              placeholder={gt`Optional description`}
              aria-label={gt`Scope description`}
            />
            <Input
              size="compact"
              font="mono"
              value={sessionFilterInput}
              onChange={(event) => setSessionFilterInput(event.target.value)}
              placeholder={gt`Optional session IDs (comma-separated)`}
              aria-label={gt`Session IDs filter`}
            />
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={collectOutcomes}
                onCheckedChange={(checked) => setCollectOutcomes(checked === true)}
              />
              <span>
                <T>Collect thread PR and issue outcomes</T>
              </span>
            </label>
            {formError ? <p className="text-xs text-destructive">{formError}</p> : null}
            <Button type="submit" size="sm" variant="outline" disabled={isCreating}>
              <LockIcon className="size-3.5" aria-hidden />
              {isCreating ? <T>Freezing…</T> : <T>Freeze scope</T>}
            </Button>
          </form>

          <div className="flex flex-col gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              <T>Saved scopes</T>
            </h3>
            {scopesQuery.status === "loading" ? (
              <div className="flex flex-col gap-2">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            ) : scopesQuery.status === "error" ? (
              <Alert variant="error">
                <AlertCircleIcon className="size-4" aria-hidden />
                <AlertTitle>
                  <T>Could not list scopes</T>
                </AlertTitle>
                <AlertDescription>{scopesQuery.error}</AlertDescription>
              </Alert>
            ) : scopes.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
                <T>
                  No frozen scopes yet. Create one above or click Harness Analyst to freeze now.
                </T>
              </p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {scopes.map((scope) => {
                  const selected = activeScope?.id === scope.id;
                  return (
                    <li key={scope.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedScopeId(scope.id)}
                        className={cn(
                          "flex w-full flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors",
                          selected
                            ? "border-foreground/30 bg-accent/60"
                            : "border-border/60 hover:bg-muted/50",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-medium text-foreground">
                            {scope.name}
                          </span>
                          <Badge variant="outline" size="sm">
                            seq {scope.throughSequence}
                          </Badge>
                        </div>
                        <div className="flex items-center justify-between gap-2 font-mono text-2xs text-muted-foreground">
                          <span className="truncate">{scope.id}</span>
                          <span>{scope.manifestSha256.slice(0, 8)}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          {activeScope === null ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-16 text-center text-sm text-muted-foreground">
              <p>
                <T>Select a frozen scope to view its cost-per-outcome report.</T>
              </p>
            </div>
          ) : scopeReport.status === "loading" ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-44 w-full" />
            </div>
          ) : scopeReport.status === "error" ? (
            <Alert variant="error">
              <AlertCircleIcon className="size-4" aria-hidden />
              <AlertTitle>
                <T>Could not load scope report</T>
              </AlertTitle>
              <AlertDescription>{scopeReport.error}</AlertDescription>
            </Alert>
          ) : scopeReport.data ? (
            <>
              <div className="flex flex-col gap-3 rounded-xl border border-border/70 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="text-base font-semibold text-foreground">
                      {scopeReport.data.scope.name}
                    </h3>
                    {scopeReport.data.scope.description ? (
                      <p className="text-xs text-muted-foreground">
                        {scopeReport.data.scope.description}
                      </p>
                    ) : null}
                  </div>
                  <Badge variant="outline" size="sm">
                    <code className="font-mono">
                      {scopeReport.data.scope.manifestSha256.slice(0, 12)}
                    </code>
                  </Badge>
                </div>

                <dl className="grid grid-cols-2 gap-4 pt-2 sm:grid-cols-4">
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-xs text-muted-foreground">
                      <T>Cost per outcome</T>
                    </dt>
                    <dd className="text-lg font-semibold text-foreground tabular-nums">
                      {formatTelemetryUsd(scopeReport.data.report.costPerAcceptedOutcomeUsd)}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-xs text-muted-foreground">
                      <T>Total scope cost</T>
                    </dt>
                    <dd className="text-lg font-semibold text-foreground tabular-nums">
                      {formatTelemetryUsd(scopeReport.data.report.cost.totalUsd)}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-xs text-muted-foreground">
                      <T>Accepted outcomes</T>
                    </dt>
                    <dd className="text-lg font-semibold text-foreground tabular-nums">
                      {formatCount(scopeReport.data.report.acceptedCount, locale)} /{" "}
                      {formatCount(scopeReport.data.report.totalOutcomes, locale)}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-xs text-muted-foreground">
                      <T>Watermark</T>
                    </dt>
                    <dd className="font-mono text-lg font-semibold text-foreground tabular-nums">
                      {scopeReport.data.scope.throughSequence}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="flex flex-col gap-2">
                <h3 className="text-sm font-medium text-foreground">
                  <T>Outcomes</T>
                </h3>
                {scopeReport.data.report.outcomes.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>No pull request, issue, or custom outcomes recorded in this scope.</T>
                  </p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border text-left text-xs text-muted-foreground">
                        <th className="py-2 pr-3 pl-2 font-normal">
                          <T>Kind</T>
                        </th>
                        <th className="py-2 pr-3 font-normal">
                          <T>Status</T>
                        </th>
                        <th className="py-2 pr-3 font-normal">
                          <T>Reference</T>
                        </th>
                        <th className="py-2 pr-2 font-normal">
                          <T>Thread</T>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {scopeReport.data.report.outcomes.map((outcome) => (
                        <tr key={outcome.outcomeId} className="border-b border-border/50">
                          <td className="py-2 pr-3 pl-2 text-xs text-foreground">
                            {outcome.outcomeKind}
                          </td>
                          <td className="py-2 pr-3">
                            <Badge
                              variant={telemetryStatusVariant(outcome.acceptedStatus)}
                              size="sm"
                            >
                              {outcome.acceptedStatus}
                            </Badge>
                          </td>
                          <td className="py-2 pr-3 font-mono text-xs text-foreground">
                            {outcome.externalRef ?? outcome.outcomeId}
                          </td>
                          <td className="py-2 pr-2 font-mono text-xs text-muted-foreground">
                            {outcome.threadId}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
