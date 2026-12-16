import {
  type AgentWorkflowSummary,
  type EnvironmentId,
  type HookCommandEntry,
  type HookHarness,
  type HooksWorkflowsDeleteHookInput,
  type HooksWorkflowsError,
  type HooksWorkflowsSnapshot,
  type HooksWorkflowsUpsertHookInput,
  isHooksWorkflowsError,
} from "@harpia/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  FileCode2Icon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { hooksWorkflowsEnvironment } from "../../../state/hooksWorkflows";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Spinner } from "../../ui/spinner";
import { Switch } from "../../ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../../ui/toggle-group";
import { toastManager } from "../../ui/toast";
import {
  SettingsPageContainer,
  SettingsSearchTarget,
  SettingsSection,
  useSettingsSearchTargetId,
} from "../settingsLayout";
import { useSettingsScope } from "../SettingsScopeContext";
import { type HookDialogTarget, HookEditorDialog } from "./HookEditorDialog";
import {
  collectDistinctEvents,
  filterHooks,
  formatBytes,
  groupAntigravityHooks,
  groupClaudeHooks,
} from "./hooksWorkflows.logic";
import { type WorkflowDialogTarget, WorkflowEditorDialog } from "./WorkflowEditorDialog";

type PendingSystemAction =
  | {
      readonly kind: "upsert";
      readonly label: string;
      readonly payload: Omit<HooksWorkflowsUpsertHookInput, "expectedRevision" | "confirmSystem">;
    }
  | {
      readonly kind: "delete";
      readonly label: string;
      readonly payload: Omit<HooksWorkflowsDeleteHookInput, "expectedRevision" | "confirmSystem">;
    }
  | {
      readonly kind: "toggle";
      readonly label: string;
      readonly groupName: string;
      readonly enabled: boolean;
    };

function extractHooksWorkflowsError(cause: Cause.Cause<unknown>): HooksWorkflowsError | null {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  return isHooksWorkflowsError(error) ? error : null;
}

export function HooksWorkflowsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="hooks" title={gt`Hooks & Workflows`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <HooksWorkflowsSections
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}

function HooksWorkflowsSections({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const canEdit = useAtomValue(hooksWorkflowsEnvironment.upsertHook.permissionAtom(environmentId));

  const snapshotQuery = useEnvironmentQuery(
    hooksWorkflowsEnvironment.snapshot({ environmentId, input: {} }),
    m,
  );
  const upsertHook = useAtomCommand(hooksWorkflowsEnvironment.upsertHook, { reportFailure: false });
  const deleteHook = useAtomCommand(hooksWorkflowsEnvironment.deleteHook, { reportFailure: false });
  const toggleGroup = useAtomCommand(hooksWorkflowsEnvironment.toggleAntigravityGroup, {
    reportFailure: false,
  });
  const readWorkflow = useAtomCommand(hooksWorkflowsEnvironment.readWorkflow, {
    reportFailure: false,
  });
  const saveWorkflow = useAtomCommand(hooksWorkflowsEnvironment.saveWorkflow, {
    reportFailure: false,
  });
  const deleteWorkflow = useAtomCommand(hooksWorkflowsEnvironment.deleteWorkflow, {
    reportFailure: false,
  });

  const searchTargetId = useSettingsSearchTargetId();
  const [activeTab, setActiveTab] = useState<"hooks" | "workflows">(() =>
    searchTargetId === "agent-workflows" ? "workflows" : "hooks",
  );
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(searchTargetId);
  if (seenSearchTargetId !== searchTargetId) {
    setSeenSearchTargetId(searchTargetId);
    if (searchTargetId === "agent-workflows") setActiveTab("workflows");
    else if (searchTargetId === "hooks") setActiveTab("hooks");
  }
  const [harnessFilter, setHarnessFilter] = useState<"all" | HookHarness>("all");
  const [eventFilter, setEventFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showSystemHooks, setShowSystemHooks] = useState(true);

  const [hookDialog, setHookDialog] = useState<{
    readonly target: HookDialogTarget;
    readonly sessionId: number;
  } | null>(null);
  const [workflowDialog, setWorkflowDialog] = useState<{
    readonly target: WorkflowDialogTarget;
    readonly sessionId: number;
    readonly loading: boolean;
  } | null>(null);
  const [pendingSystemAction, setPendingSystemAction] = useState<PendingSystemAction | null>(null);
  const [armedDeleteKey, setArmedDeleteKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const sessionCounterRef = useRef(0);
  const activeWorkflowSessionRef = useRef<number | null>(null);
  const nextSessionId = () => {
    sessionCounterRef.current += 1;
    return sessionCounterRef.current;
  };

  const snapshot: HooksWorkflowsSnapshot | null = snapshotQuery.data;

  function revisionFor(harness: HookHarness): string | undefined {
    if (!snapshot) return undefined;
    return harness === "antigravity" ? snapshot.antigravity.revision : snapshot.claude.revision;
  }

  async function executeUpsert(
    payload: Omit<HooksWorkflowsUpsertHookInput, "expectedRevision" | "confirmSystem">,
    confirmSystem: boolean,
  ) {
    setBusy(true);
    const expectedRevision = revisionFor(payload.harness);
    const res = await upsertHook({
      environmentId,
      input: {
        ...payload,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(confirmSystem ? { confirmSystem: true } : {}),
      },
    });
    setBusy(false);
    if (res._tag === "Failure") {
      const domainError = extractHooksWorkflowsError(res.cause);
      if (domainError?.code === "system_hook_protected" && !confirmSystem) {
        setPendingSystemAction({
          kind: "upsert",
          label: payload.groupName ? `${payload.groupName} (${payload.event})` : payload.event,
          payload,
        });
        return;
      }
      if (domainError?.code === "conflict") {
        snapshotQuery.refresh();
        setPendingSystemAction(null);
        if (payload.mode === "update") setHookDialog(null);
      }
      toastManager.add({
        type: "error",
        title: formatEnvironmentQueryError(res.cause, m),
      });
      return;
    }
    setHookDialog(null);
    setPendingSystemAction(null);
    toastManager.add({
      type: "success",
      title: payload.mode === "update" ? gt`Hook updated` : gt`Hook added`,
    });
  }

  async function executeDelete(
    payload: Omit<HooksWorkflowsDeleteHookInput, "expectedRevision" | "confirmSystem">,
    confirmSystem: boolean,
  ) {
    setBusy(true);
    const expectedRevision = revisionFor(payload.harness);
    const res = await deleteHook({
      environmentId,
      input: {
        ...payload,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(confirmSystem ? { confirmSystem: true } : {}),
      },
    });
    setBusy(false);
    if (res._tag === "Failure") {
      const domainError = extractHooksWorkflowsError(res.cause);
      if (domainError?.code === "system_hook_protected" && !confirmSystem) {
        setArmedDeleteKey(null);
        setPendingSystemAction({
          kind: "delete",
          label: payload.groupName
            ? payload.event
              ? `${payload.groupName} (${payload.event})`
              : payload.groupName
            : (payload.event ?? ""),
          payload,
        });
        return;
      }
      if (domainError?.code === "conflict") {
        snapshotQuery.refresh();
        setArmedDeleteKey(null);
        setPendingSystemAction(null);
      }
      toastManager.add({
        type: "error",
        title: formatEnvironmentQueryError(res.cause, m),
      });
      return;
    }
    setArmedDeleteKey(null);
    setPendingSystemAction(null);
    toastManager.add({
      type: "success",
      title: gt`Hook removed`,
    });
  }

  async function executeToggleGroup(groupName: string, enabled: boolean, confirmSystem: boolean) {
    setBusy(true);
    const expectedRevision = revisionFor("antigravity");
    const res = await toggleGroup({
      environmentId,
      input: {
        groupName,
        enabled,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(confirmSystem ? { confirmSystem: true } : {}),
      },
    });
    setBusy(false);
    if (res._tag === "Failure") {
      const domainError = extractHooksWorkflowsError(res.cause);
      if (domainError?.code === "system_hook_protected" && !confirmSystem) {
        setPendingSystemAction({
          kind: "toggle",
          label: groupName,
          groupName,
          enabled,
        });
        return;
      }
      if (domainError?.code === "conflict") {
        snapshotQuery.refresh();
        setPendingSystemAction(null);
      }
      toastManager.add({
        type: "error",
        title: formatEnvironmentQueryError(res.cause, m),
      });
      return;
    }
    setPendingSystemAction(null);
    toastManager.add({
      type: "success",
      title: enabled ? gt`Hook group enabled` : gt`Hook group disabled`,
    });
  }

  async function openWorkflowEditor(wf: AgentWorkflowSummary) {
    const sid = nextSessionId();
    activeWorkflowSessionRef.current = sid;
    setWorkflowDialog({
      target: { mode: "edit", name: wf.name, content: null },
      sessionId: sid,
      loading: true,
    });
    const res = await readWorkflow({ environmentId, input: { name: wf.name } });
    if (res._tag === "Failure") {
      setWorkflowDialog((current) => (current?.sessionId === sid ? null : current));
      if (activeWorkflowSessionRef.current === sid) {
        activeWorkflowSessionRef.current = null;
        toastManager.add({
          type: "error",
          title: formatEnvironmentQueryError(res.cause, m),
        });
      }
      return;
    }
    setWorkflowDialog((current) => {
      if (current?.sessionId !== sid) return current;
      return {
        target: { mode: "edit", name: res.value.name, content: res.value.content },
        sessionId: sid,
        loading: false,
      };
    });
  }

  async function handleSaveWorkflow(name: string, content: string) {
    setBusy(true);
    const res = await saveWorkflow({ environmentId, input: { name, content } });
    setBusy(false);
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: formatEnvironmentQueryError(res.cause, m),
      });
      return;
    }
    activeWorkflowSessionRef.current = null;
    setWorkflowDialog(null);
    toastManager.add({
      type: "success",
      title: gt`Workflow saved`,
    });
  }

  async function handleDeleteWorkflow(name: string) {
    const key = `wf:${name}`;
    if (armedDeleteKey !== key) {
      setArmedDeleteKey(key);
      return;
    }
    setBusy(true);
    const res = await deleteWorkflow({ environmentId, input: { name } });
    setBusy(false);
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: formatEnvironmentQueryError(res.cause, m),
      });
      return;
    }
    setArmedDeleteKey(null);
    toastManager.add({
      type: "success",
      title: gt`Workflow removed`,
    });
  }

  function requestDeleteHook(entry: HookCommandEntry) {
    const payload: Omit<HooksWorkflowsDeleteHookInput, "expectedRevision" | "confirmSystem"> = {
      harness: entry.harness,
      ...(entry.groupName === null ? {} : { groupName: entry.groupName }),
      event: entry.event,
      entryIndex: entry.entryIndex,
      subHookIndex: entry.subHookIndex,
    };
    if (entry.origin === "system") {
      setPendingSystemAction({
        kind: "delete",
        label: entry.groupName ? `${entry.groupName} (${entry.event})` : entry.event,
        payload,
      });
      return;
    }
    const key = `hook:${entry.id}`;
    if (armedDeleteKey !== key) {
      setArmedDeleteKey(key);
      return;
    }
    void executeDelete(payload, false);
  }

  const distinctEvents = snapshot ? collectDistinctEvents(snapshot.hooks) : [];
  const effectiveEventFilter =
    eventFilter === "all" || distinctEvents.includes(eventFilter) ? eventFilter : "all";
  const filterOpts = {
    harness: harnessFilter,
    event: effectiveEventFilter,
    query: searchQuery,
    showSystem: showSystemHooks,
  } as const;
  const filteredHooks = snapshot ? filterHooks(snapshot.hooks, filterOpts) : [];
  const groupedAntigravity = snapshot
    ? groupAntigravityHooks(snapshot.antigravityGroups, filteredHooks, filterOpts)
    : [];
  const groupedClaude = groupClaudeHooks(filteredHooks);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="hooks"
        title={gt`Hooks & Workflows`}
        description={gt`Manage AI lifecycle hooks and reusable Python agent workflows.`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <ToggleGroup
            value={[activeTab]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "hooks" || next === "workflows") setActiveTab(next);
            }}
          >
            <ToggleGroupItem value="hooks">
              <WebhookIcon className="size-3.5" />
              {gt`Hooks`}
            </ToggleGroupItem>
            <ToggleGroupItem value="workflows">
              <FileCode2Icon className="size-3.5" />
              {gt`Workflows`}
            </ToggleGroupItem>
          </ToggleGroup>

          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => snapshotQuery.refresh()}
            >
              <RefreshCwIcon className="size-3.5" />
              {gt`Refresh`}
            </Button>
            {activeTab === "hooks" ? (
              <Button
                size="sm"
                disabled={!canEdit || busy}
                onClick={() =>
                  setHookDialog({
                    target: {
                      mode: "create",
                      defaultHarness: harnessFilter === "claude" ? "claude" : "antigravity",
                    },
                    sessionId: nextSessionId(),
                  })
                }
              >
                <PlusIcon className="size-3.5" />
                {gt`Add hook`}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={!canEdit || busy}
                onClick={() => {
                  const sid = nextSessionId();
                  activeWorkflowSessionRef.current = sid;
                  setWorkflowDialog({
                    target: { mode: "create" },
                    sessionId: sid,
                    loading: false,
                  });
                }}
              >
                <PlusIcon className="size-3.5" />
                {gt`New workflow`}
              </Button>
            )}
          </div>
        </div>

        {snapshotQuery.isPending && snapshot === null ? (
          <div className="flex items-center justify-center py-12">
            <Spinner />
          </div>
        ) : snapshotQuery.error !== null && snapshot === null ? (
          <div className="px-4 py-6 text-sm text-destructive">{snapshotQuery.error}</div>
        ) : snapshot === null ? null : activeTab === "hooks" ? (
          <div className="flex flex-col gap-4 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                value={[harnessFilter]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (next === "all" || next === "antigravity" || next === "claude") {
                    setHarnessFilter(next);
                  }
                }}
              >
                <ToggleGroupItem value="all">{gt`All`}</ToggleGroupItem>
                <ToggleGroupItem value="antigravity">{gt`Antigravity`}</ToggleGroupItem>
                <ToggleGroupItem value="claude">{gt`Claude Code`}</ToggleGroupItem>
              </ToggleGroup>

              <div className="w-44">
                <Select
                  value={effectiveEventFilter}
                  onValueChange={(value) => {
                    if (value) setEventFilter(value);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {effectiveEventFilter === "all" ? gt`All events` : effectiveEventFilter}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="all">{gt`All events`}</SelectItem>
                    {distinctEvents.map((ev) => (
                      <SelectItem key={ev} value={ev}>
                        {ev}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="min-w-44 flex-1">
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={gt`Search hooks or commands`}
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch checked={showSystemHooks} onCheckedChange={setShowSystemHooks} />
                <span>{gt`Show system hooks`}</span>
              </label>
            </div>

            {snapshot.antigravity.parseError ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                {gt`Antigravity hooks.json could not be parsed. Fix syntax errors before editing.`}
              </div>
            ) : null}
            {snapshot.claude.parseError ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                {gt`Claude settings.json could not be parsed. Fix syntax errors before editing.`}
              </div>
            ) : null}

            {harnessFilter !== "claude" ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {gt`Antigravity`}
                  </h3>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {snapshot.antigravity.path}
                  </span>
                </div>
                {groupedAntigravity.length === 0 ? (
                  <p className="rounded-md border px-3 py-4 text-xs text-muted-foreground">
                    {gt`No Antigravity hooks match the current filter.`}
                  </p>
                ) : (
                  groupedAntigravity.map(({ group, hooks }) => (
                    <div key={group.name} className="rounded-md border">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-sm font-medium">{group.name}</span>
                          {group.origin === "system" ? (
                            <Badge variant="warning">
                              <ShieldAlertIcon className="size-3" />
                              {gt`System`}
                            </Badge>
                          ) : (
                            <Badge variant="secondary">{gt`User`}</Badge>
                          )}
                          <span className="text-xs text-muted-foreground">
                            {gt`${plural(
                              { count: group.hookCount },
                              {
                                one: part`${{ count: group.hookCount }} hook`,
                                other: part`${{ count: group.hookCount }} hooks`,
                              },
                            )}`}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch
                            aria-label={gt`Toggle ${{ name: group.name }}`}
                            checked={group.enabled}
                            disabled={!canEdit || busy}
                            onCheckedChange={(checked) => {
                              if (group.origin === "system") {
                                setPendingSystemAction({
                                  kind: "toggle",
                                  label: group.name,
                                  groupName: group.name,
                                  enabled: checked,
                                });
                              } else {
                                void executeToggleGroup(group.name, checked, false);
                              }
                            }}
                          />
                        </div>
                      </div>
                      <div className="divide-y">
                        {hooks.map((hook) => (
                          <HookRow
                            key={hook.id}
                            hook={hook}
                            canEdit={canEdit}
                            busy={busy}
                            armedDelete={armedDeleteKey === `hook:${hook.id}`}
                            onEdit={() =>
                              setHookDialog({
                                target: { mode: "edit", entry: hook },
                                sessionId: nextSessionId(),
                              })
                            }
                            onDelete={() => requestDeleteHook(hook)}
                          />
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            ) : null}

            {harnessFilter !== "antigravity" ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {gt`Claude Code`}
                  </h3>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {snapshot.claude.path}
                  </span>
                </div>
                {groupedClaude.length === 0 ? (
                  <p className="rounded-md border px-3 py-4 text-xs text-muted-foreground">
                    {gt`No Claude Code hooks match the current filter.`}
                  </p>
                ) : (
                  groupedClaude.map(({ event, hooks }) => (
                    <div key={event} className="rounded-md border">
                      <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2">
                        <span className="font-mono text-sm font-medium">{event}</span>
                        <span className="text-xs text-muted-foreground">
                          {gt`${plural(
                            { count: hooks.length },
                            {
                              one: part`${{ count: hooks.length }} hook`,
                              other: part`${{ count: hooks.length }} hooks`,
                            },
                          )}`}
                        </span>
                      </div>
                      <div className="divide-y">
                        {hooks.map((hook) => (
                          <HookRow
                            key={hook.id}
                            hook={hook}
                            canEdit={canEdit}
                            busy={busy}
                            armedDelete={armedDeleteKey === `hook:${hook.id}`}
                            onEdit={() =>
                              setHookDialog({
                                target: { mode: "edit", entry: hook },
                                sessionId: nextSessionId(),
                              })
                            }
                            onDelete={() => requestDeleteHook(hook)}
                          />
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </div>
        ) : (
          <SettingsSearchTarget id="agent-workflows" className="flex flex-col gap-3 p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">
                {gt`Reusable Python workflow scripts run via run_workflow.`}
              </span>
              <span className="truncate font-mono text-xs text-muted-foreground">
                {snapshot.workflowsDir}
              </span>
            </div>
            {snapshot.workflows.length === 0 ? (
              <p className="rounded-md border px-3 py-6 text-center text-xs text-muted-foreground">
                {gt`No workflows found in ~/.agents/workflows yet.`}
              </p>
            ) : (
              <div className="divide-y rounded-md border">
                {snapshot.workflows.map((wf) => (
                  <div
                    key={wf.name}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <FileCode2Icon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="font-mono text-sm font-medium">{wf.name}</span>
                        <Badge variant="outline">{formatBytes(wf.sizeBytes)}</Badge>
                      </div>
                      {wf.description ? (
                        <p className="mt-1 truncate text-xs text-muted-foreground">
                          {wf.description}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void openWorkflowEditor(wf)}
                      >
                        <PencilIcon className="size-3.5" />
                        {canEdit ? gt`Edit` : gt`View`}
                      </Button>
                      <Button
                        variant={armedDeleteKey === `wf:${wf.name}` ? "destructive" : "ghost"}
                        size="sm"
                        disabled={!canEdit || busy}
                        onClick={() => void handleDeleteWorkflow(wf.name)}
                      >
                        <Trash2Icon className="size-3.5" />
                        {armedDeleteKey === `wf:${wf.name}` ? gt`Remove?` : gt`Remove`}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </SettingsSearchTarget>
        )}
      </SettingsSection>

      <HookEditorDialog
        target={hookDialog?.target ?? null}
        sessionId={hookDialog?.sessionId ?? 0}
        saving={busy}
        onClose={() => setHookDialog(null)}
        onSubmit={(payload, requiresSystemConfirm) => {
          if (requiresSystemConfirm) {
            setPendingSystemAction({
              kind: "upsert",
              label: payload.groupName ? `${payload.groupName} (${payload.event})` : payload.event,
              payload,
            });
          } else {
            void executeUpsert(payload, false);
          }
        }}
      />

      <WorkflowEditorDialog
        target={workflowDialog?.target ?? null}
        sessionId={workflowDialog?.sessionId ?? 0}
        loading={workflowDialog?.loading ?? false}
        saving={busy}
        canEdit={canEdit}
        onClose={() => {
          activeWorkflowSessionRef.current = null;
          setWorkflowDialog(null);
        }}
        onSave={(name, content) => void handleSaveWorkflow(name, content)}
      />

      <AlertDialog
        open={pendingSystemAction !== null}
        onOpenChange={(next) => {
          if (!next && !busy) setPendingSystemAction(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Modify managed system hook?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`This hook is managed by Orca, Harpia, or ai-memory. Changing, disabling, or deleting it may break status tracking, file protection, or memory capture.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={busy} />}>
              {gt`Cancel`}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (!pendingSystemAction) return;
                if (pendingSystemAction.kind === "toggle") {
                  void executeToggleGroup(
                    pendingSystemAction.groupName,
                    pendingSystemAction.enabled,
                    true,
                  );
                } else if (pendingSystemAction.kind === "delete") {
                  void executeDelete(pendingSystemAction.payload, true);
                } else {
                  void executeUpsert(pendingSystemAction.payload, true);
                }
              }}
            >
              {gt`Proceed anyway`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}

function HookRow({
  hook,
  canEdit,
  busy,
  armedDelete,
  onEdit,
  onDelete,
}: {
  readonly hook: HookCommandEntry;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly armedDelete: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const fullCommand =
    hook.args.length > 0 ? `${hook.command} ${hook.args.join(" ")}` : hook.command;
  return (
    <div className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{hook.event}</Badge>
          {hook.matcher !== null && hook.matcher.length > 0 ? (
            <Badge variant="secondary">{hook.matcher}</Badge>
          ) : null}
          {hook.harness === "claude" && hook.origin === "system" ? (
            <Badge variant="warning">
              <ShieldAlertIcon className="size-3" />
              {gt`System`}
            </Badge>
          ) : null}
          {hook.timeout !== null ? (
            <span className="text-xs text-muted-foreground">{`${hook.timeout}s`}</span>
          ) : null}
        </div>
        <p className="break-all font-mono text-xs text-muted-foreground">{fullCommand}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button variant="ghost" size="sm" disabled={!canEdit || busy} onClick={onEdit}>
          <PencilIcon className="size-3.5" />
          {gt`Edit`}
        </Button>
        <Button
          variant={armedDelete ? "destructive" : "ghost"}
          size="sm"
          disabled={!canEdit || busy}
          onClick={onDelete}
        >
          <Trash2Icon className="size-3.5" />
          {armedDelete ? gt`Remove?` : gt`Remove`}
        </Button>
      </div>
    </div>
  );
}
