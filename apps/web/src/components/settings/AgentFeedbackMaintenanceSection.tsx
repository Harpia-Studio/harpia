import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@harpia/client-runtime/state/runtime";
import {
  AgentFeedbackMode,
  type AgentFeedbackLogEntry,
  type EnvironmentId,
} from "@harpia/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const AGENT_FEEDBACK_MODES = AgentFeedbackMode.literals;

const AGENT_FEEDBACK_MODE_LABELS: Record<AgentFeedbackMode, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};

const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents do not record Harpia bug reports."),
  "on-request": msg(
    "When you ask, agents show an anonymized report and record it locally once you approve.",
  ),
  auto: msg(
    "Agents automatically record anonymized reports to SQLite and the local JSONL log when a Harpia tool or command fails.",
  ),
};

const FEEDBACK_KIND_LABELS: Record<AgentFeedbackLogEntry["kind"], string> = {
  bug: msg("Bug"),
  confusing: msg("Confusing"),
  missing_capability: msg("Missing capability"),
  wrong_docs: msg("Wrong docs"),
  other: msg("Other"),
};

function formatReportTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function AgentFeedbackMaintenanceSection() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const { scope, environment, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["agentFeedback"]);

  const supportsAgentFeedback =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(
      (candidate) => candidate.serverConfig?.environment.capabilities.agentFeedback === true,
    );

  const singleEnvironmentId: EnvironmentId | null =
    scope.environmentIds.length === 1 && environment !== null ? environment.environmentId : null;

  if (!supportsAgentFeedback) return null;

  return (
    <SettingsSection
      id="agent-feedback-reports"
      title={gt`Agent bug reports`}
      description={gt`Anonymized bug and tool-failure reports recorded by coding agents in SQLite and mirrored to a local JSONL file.`}
    >
      {scope.kind !== "project" && scope.kind !== "checkout" ? (
        <SettingsRow
          serverScoped
          settingKeys={["agentFeedback"]}
          {...searchableSetting("agent-feedback-log")}
          title={gt`Automatic reporting`}
          description={
            mixed
              ? gt`The selected machines use different agent feedback modes.`
              : m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode])
          }
          control={
            <Select
              value={mixed ? null : settings.agentFeedback.mode}
              onValueChange={(mode) => {
                if (mode !== null) updateSettings({ agentFeedback: { mode } });
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-40"
                aria-label={gt`Agent bug reporting mode`}
              >
                <SelectValue>
                  {(mode: AgentFeedbackMode | null) =>
                    mode === null ? gt`Mixed` : m(AGENT_FEEDBACK_MODE_LABELS[mode])
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {AGENT_FEEDBACK_MODES.map((mode) => (
                  <SelectItem key={mode} hideIndicator value={mode}>
                    {m(AGENT_FEEDBACK_MODE_LABELS[mode])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}

      {singleEnvironmentId !== null ? (
        <EnvironmentFeedbackLogPanel
          key={singleEnvironmentId}
          environmentId={singleEnvironmentId}
        />
      ) : (
        <SettingsRow
          title={gt`Local report log`}
          description={gt`Select a single environment to inspect or clear recorded agent bug reports.`}
        />
      )}
    </SettingsSection>
  );
}

function EnvironmentFeedbackLogPanel(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const canList = useAtomValue(serverEnvironment.listFeedbackReports.permissionAtom(environmentId));
  const canClear = useAtomValue(
    serverEnvironment.clearFeedbackReports.permissionAtom(environmentId),
  );
  const reportsQuery = useEnvironmentQuery(
    canList ? serverEnvironment.feedbackReports({ environmentId, input: { limit: 50 } }) : null,
  );
  const clearReports = useAtomCommand(serverEnvironment.clearFeedbackReports, {
    reportFailure: false,
  });

  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const data = reportsQuery.data;
  const loading = reportsQuery.isPending;
  const error = reportsQuery.error;

  const handleRefresh = () => {
    if (!canList) return;
    reportsQuery.refresh();
  };

  const handleCopyPath = async () => {
    if (!data?.logFilePath) return;
    try {
      await navigator.clipboard.writeText(data.logFilePath);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not copy log file path`,
      });
    }
  };

  const handleClear = async () => {
    setClearing(true);
    setConfirmClear(false);
    const result = await clearReports({ environmentId, input: {} });
    setClearing(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Cleared agent bug reports`,
      });
      reportsQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not clear agent bug reports`,
        description: errorDisplayMessage(squashAtomCommandFailure(result)),
      });
    }
  };

  if (!canList) {
    return (
      <SettingsRow
        title={gt`Local report log`}
        description={gt`Diagnostics read permission is required to inspect recorded agent bug reports on this environment.`}
      />
    );
  }

  const totalCount = data?.totalCount ?? 0;
  const reports = data?.reports ?? [];
  const logFilePath = data?.logFilePath ?? "";

  return (
    <>
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-2">
            <T>Local report log</T>
            {data !== null ? (
              <Badge variant={totalCount > 0 ? "secondary" : "outline"} size="sm">
                {totalCount === 1 ? gt`1 report` : gt`${{ count: totalCount }} reports`}
              </Badge>
            ) : null}
          </span>
        }
        description={
          logFilePath !== "" ? (
            <span className="block break-all font-mono text-xs">{logFilePath}</span>
          ) : loading ? (
            gt`Loading local report log...`
          ) : (
            gt`No local report log path available.`
          )
        }
        status={error ?? undefined}
        control={
          <div className="flex flex-wrap items-center gap-1.5">
            {logFilePath !== "" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleCopyPath()}
              >
                {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                <span>{copied ? gt`Copied` : gt`Copy path`}</span>
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={handleRefresh}
              aria-label={gt`Refresh agent bug reports`}
            >
              <RefreshCwIcon className="size-3.5" />
              <span>{gt`Refresh`}</span>
            </Button>
            {canClear && totalCount > 0 ? (
              confirmClear ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={clearing}
                    onClick={() => void handleClear()}
                  >
                    <T>Confirm clear</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={clearing}
                    onClick={() => setConfirmClear(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={clearing}
                  onClick={() => setConfirmClear(true)}
                >
                  <Trash2Icon className="size-3.5" />
                  <span>{gt`Clear`}</span>
                </Button>
              )
            ) : null}
          </div>
        }
      >
        {reports.length > 0 ? (
          <Collapsible open={expanded} onOpenChange={setExpanded} className="mt-2">
            <CollapsibleTrigger className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
              {expanded ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              <span>
                {expanded
                  ? gt`Hide recent reports`
                  : gt`Show recent reports (${{ count: reports.length }})`}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel className="mt-2">
              <div className="space-y-2">
                {reports.slice(0, 15).map((report) => (
                  <div
                    key={report.id}
                    className="rounded-lg border border-border/70 bg-muted/20 p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" size="sm">
                          {m(FEEDBACK_KIND_LABELS[report.kind])}
                        </Badge>
                        <span className="font-mono font-medium text-foreground">
                          {report.subject || gt`general`}
                        </span>
                        {report.errorCode ? (
                          <Badge variant="secondary" size="sm">
                            {report.errorCode}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="text-muted-foreground">
                        {formatReportTimestamp(report.createdAt)}
                      </span>
                    </div>
                    <div className="mt-2 space-y-1 text-muted-foreground">
                      <p>
                        <span className="font-medium text-foreground">{gt`Expected:`}</span>{" "}
                        {report.expected}
                      </p>
                      <p>
                        <span className="font-medium text-foreground">{gt`Actual:`}</span>{" "}
                        {report.actual}
                      </p>
                      {report.workaround ? (
                        <p>
                          <span className="font-medium text-foreground">{gt`Workaround:`}</span>{" "}
                          {report.workaround}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        ) : null}
      </SettingsRow>
    </>
  );
}
