import {
  type AgentWorkflowSummary,
  type BuiltinGuardId,
  type BuiltinGuardrailsStatus,
  type EnvironmentId,
  type HookCommandEntry,
  type HookHarness,
  type HooksWorkflowsDeleteHookInput,
  type HooksWorkflowsError,
  type HooksWorkflowsSnapshot,
  type HooksWorkflowsSyncBuiltinGuardsInput,
  type HooksWorkflowsUpsertHookInput,
  isHooksWorkflowsError,
} from "@harpia/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EyeIcon,
  FileCode2Icon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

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
import { toastManager } from "../../ui/toast";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTargetId,
} from "../settingsLayout";
import { useSettingsScope } from "../SettingsScopeContext";
import { type HookDialogTarget, HookEditorDialog } from "./HookEditorDialog";
import {
  collectDistinctEvents,
  filterHooks,
  filterWorkflows,
  formatBytes,
  groupAntigravityHooks,
  groupClaudeHooks,
  summarizeEvents,
} from "./hooksWorkflows.logic";
import { type WorkflowDialogTarget, WorkflowEditorDialog } from "./WorkflowEditorDialog";

const REMOVE_CONFIRM_MS = 3500;

type ViewTab = "all" | "antigravity" | "claude" | "workflows";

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
  const syncBuiltinGuards = useAtomCommand(hooksWorkflowsEnvironment.syncBuiltinGuards, {
    reportFailure: false,
  });

  const searchTargetId = useSettingsSearchTargetId();
  const [activeTab, setActiveTab] = useState<ViewTab>(() =>
    searchTargetId === "agent-workflows" ? "workflows" : "all",
  );
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(searchTargetId);
  if (seenSearchTargetId !== searchTargetId) {
    setSeenSearchTargetId(searchTargetId);
    if (searchTargetId === "agent-workflows") setActiveTab("workflows");
    else if (searchTargetId === "hooks") setActiveTab("all");
  }

  const [eventFilter, setEventFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showSystemHooks, setShowSystemHooks] = useState(true);
  const [expandedAntigravityGroups, setExpandedAntigravityGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [expandedClaudeEvents, setExpandedClaudeEvents] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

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
  const removeTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- clears the inline remove-confirmation timeout on unmount
  useEffect(() => {
    return () => {
      if (removeTimerRef.current !== null) {
        window.clearTimeout(removeTimerRef.current);
      }
    };
  }, []);

  const nextSessionId = () => {
    sessionCounterRef.current += 1;
    return sessionCounterRef.current;
  };

  const armDelete = (key: string) => {
    if (removeTimerRef.current !== null) {
      window.clearTimeout(removeTimerRef.current);
    }
    setArmedDeleteKey(key);
    removeTimerRef.current = window.setTimeout(() => {
      removeTimerRef.current = null;
      setArmedDeleteKey((current) => (current === key ? null : current));
    }, REMOVE_CONFIRM_MS);
  };

  const clearArmedDelete = () => {
    if (removeTimerRef.current !== null) {
      window.clearTimeout(removeTimerRef.current);
      removeTimerRef.current = null;
    }
    setArmedDeleteKey(null);
  };

  const toggleAntigravityExpanded = (groupName: string) => {
    setExpandedAntigravityGroups((current) => {
      const next = new Set(current);
      if (next.has(groupName)) next.delete(groupName);
      else next.add(groupName);
      return next;
    });
  };

  const toggleClaudeExpanded = (eventName: string) => {
    setExpandedClaudeEvents((current) => {
      const next = new Set(current);
      if (next.has(eventName)) next.delete(eventName);
      else next.add(eventName);
      return next;
    });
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
    // Keep the newly created/updated group visible so the user sees immediate confirmation.
    if (payload.harness === "antigravity" && payload.groupName) {
      const targetGroup = payload.groupName;
      setExpandedAntigravityGroups((current) => new Set(current).add(targetGroup));
    } else if (payload.harness === "claude") {
      setExpandedClaudeEvents((current) => new Set(current).add(payload.event));
    }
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
        clearArmedDelete();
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
        clearArmedDelete();
        setPendingSystemAction(null);
      }
      toastManager.add({
        type: "error",
        title: formatEnvironmentQueryError(res.cause, m),
      });
      return;
    }
    clearArmedDelete();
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
      armDelete(key);
      return;
    }
    clearArmedDelete();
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
    toastManager.add({
      type: "success",
      title: gt`Workflow removed`,
    });
  }

  async function handleSyncBuiltinGuards(input: HooksWorkflowsSyncBuiltinGuardsInput) {
    setBusy(true);
    const res = await syncBuiltinGuards({ environmentId, input });
    setBusy(false);
    if (res._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: formatEnvironmentQueryError(res.cause, m),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title:
        input.action === "uninstall"
          ? gt`Built-in guardrails uninstalled`
          : input.action === "install"
            ? gt`Built-in guardrails installed`
            : gt`Guardrail settings updated`,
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
      armDelete(key);
      return;
    }
    clearArmedDelete();
    void executeDelete(payload, false);
  }

  const distinctEvents = snapshot ? collectDistinctEvents(snapshot.hooks) : [];
  const effectiveEventFilter =
    eventFilter === "all" || distinctEvents.includes(eventFilter) ? eventFilter : "all";
  const normalizedQuery = searchQuery.trim();
  const hasActiveHookFilter = normalizedQuery.length > 0 || effectiveEventFilter !== "all";
  const filterOpts = {
    harness: "all",
    event: effectiveEventFilter,
    query: searchQuery,
    showSystem: showSystemHooks,
  } as const;
  const filteredHooks = snapshot ? filterHooks(snapshot.hooks, filterOpts) : [];
  const groupedAntigravity = snapshot
    ? groupAntigravityHooks(snapshot.antigravityGroups, filteredHooks, filterOpts)
    : [];
  const groupedClaude = groupClaudeHooks(filteredHooks);
  const filteredWorkflows = snapshot ? filterWorkflows(snapshot.workflows, searchQuery) : [];

  const antigravityHookCount = groupedAntigravity.reduce((sum, item) => sum + item.hooks.length, 0);
  const claudeHookCount = groupedClaude.reduce((sum, item) => sum + item.hooks.length, 0);

  const showAntigravitySection = activeTab === "all" || activeTab === "antigravity";
  const showClaudeSection = activeTab === "all" || activeTab === "claude";
  const showWorkflowsSection = activeTab === "all" || activeTab === "workflows";

  const allAntigravityExpanded =
    groupedAntigravity.length > 0 &&
    groupedAntigravity.every((item) => expandedAntigravityGroups.has(item.group.name));
  const allClaudeExpanded =
    groupedClaude.length > 0 && groupedClaude.every((item) => expandedClaudeEvents.has(item.event));

  const openCreateHook = () =>
    setHookDialog({
      target: {
        mode: "create",
        defaultHarness: activeTab === "claude" ? "claude" : "antigravity",
      },
      sessionId: nextSessionId(),
    });

  const openCreateWorkflow = () => {
    const sid = nextSessionId();
    activeWorkflowSessionRef.current = sid;
    setWorkflowDialog({
      target: { mode: "create" },
      sessionId: sid,
      loading: false,
    });
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="hooks"
        title={gt`Hooks & Workflows`}
        description={gt`Manage global AI lifecycle hooks and reusable Python agent workflows.`}
        headerAction={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="icon-sm"
              disabled={busy}
              aria-label={gt`Refresh`}
              onClick={() => snapshotQuery.refresh()}
            >
              <RefreshCwIcon aria-hidden className="size-3.5" />
            </Button>
            {canEdit ? (
              <>
                <Button size="sm" variant="outline" disabled={busy} onClick={openCreateWorkflow}>
                  <FileCode2Icon aria-hidden className="size-3.5" />
                  {gt`New workflow`}
                </Button>
                <Button size="sm" disabled={busy} onClick={openCreateHook}>
                  <PlusIcon aria-hidden className="size-3.5" />
                  {gt`Add hook`}
                </Button>
              </>
            ) : null}
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 sm:px-4">
          <div
            role="tablist"
            aria-label={gt`Filter view`}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted/50 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "all"}
              onClick={() => setActiveTab("all")}
              className={
                activeTab === "all"
                  ? "cursor-pointer rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs"
                  : "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              }
            >
              {gt`All`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "antigravity"}
              onClick={() => setActiveTab("antigravity")}
              className={
                activeTab === "antigravity"
                  ? "cursor-pointer rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs"
                  : "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              }
            >
              {gt`Antigravity (${{ count: antigravityHookCount }})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "claude"}
              onClick={() => setActiveTab("claude")}
              className={
                activeTab === "claude"
                  ? "cursor-pointer rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs"
                  : "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              }
            >
              {gt`Claude Code (${{ count: claudeHookCount }})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "workflows"}
              onClick={() => setActiveTab("workflows")}
              className={
                activeTab === "workflows"
                  ? "cursor-pointer rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs"
                  : "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              }
            >
              {gt`Workflows (${{ count: filteredWorkflows.length }})`}
            </button>
          </div>

          <div className="relative flex min-w-44 flex-1 items-center">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute start-2.5 z-10 size-3.5 text-muted-foreground"
            />
            <div className="w-full [&_[data-slot=input]]:ps-8">
              <Input
                type="search"
                size="sm"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={gt`Search hooks, commands, or workflows…`}
                aria-label={gt`Search hooks, commands, or workflows`}
              />
            </div>
          </div>

          {activeTab !== "workflows" ? (
            <>
              <div className="w-36 shrink-0">
                <Select
                  value={effectiveEventFilter}
                  onValueChange={(value) => {
                    if (value) setEventFilter(value);
                  }}
                >
                  <SelectTrigger size="sm">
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

              <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Switch checked={showSystemHooks} onCheckedChange={setShowSystemHooks} />
                <span>{gt`System hooks`}</span>
              </label>
            </>
          ) : null}
        </div>
      </SettingsSection>

      {snapshot === null ? (
        <SettingsSection id="hooks-loading" title={gt`Hooks`}>
          {snapshotQuery.error === null ? (
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  <Spinner size="sm" tone="muted" />
                  <span>{gt`Loading hooks and workflows…`}</span>
                </span>
              }
              role="status"
              aria-live="polite"
              aria-busy="true"
            />
          ) : (
            <SettingsRow
              title={gt`Couldn't load hooks and workflows`}
              description={snapshotQuery.error}
              control={
                <Button size="sm" variant="outline" onClick={() => snapshotQuery.refresh()}>
                  {gt`Retry`}
                </Button>
              }
            />
          )}
        </SettingsSection>
      ) : (
        <>
          {activeTab !== "workflows" ? (
            <BuiltinGuardrailsSection
              status={snapshot.builtinGuardrails}
              canEdit={canEdit}
              busy={busy}
              onSync={(input) => {
                void handleSyncBuiltinGuards(input);
              }}
            />
          ) : null}

          {showAntigravitySection ? (
            <SettingsSection
              id="antigravity-hooks"
              title={gt`Antigravity`}
              headerAction={
                groupedAntigravity.length > 0 && !hasActiveHookFilter ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      setExpandedAntigravityGroups(
                        allAntigravityExpanded
                          ? new Set()
                          : new Set(groupedAntigravity.map((item) => item.group.name)),
                      )
                    }
                  >
                    {allAntigravityExpanded ? gt`Collapse all` : gt`Expand all`}
                  </Button>
                ) : null
              }
            >
              {snapshot.antigravity.parseError ? (
                <div className="border-b border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs text-destructive sm:px-4">
                  {gt`Antigravity hooks.json could not be parsed. Fix syntax errors before editing.`}
                </div>
              ) : null}

              {groupedAntigravity.length === 0 ? (
                <SettingsRow
                  title={
                    hasActiveHookFilter
                      ? gt`No Antigravity hooks match the current filter`
                      : gt`No Antigravity hooks configured`
                  }
                  description={
                    hasActiveHookFilter
                      ? gt`Try a different filter term or event.`
                      : gt`Add a lifecycle hook to run guards or scripts on Antigravity events.`
                  }
                />
              ) : (
                <div className="divide-y divide-border/50">
                  {groupedAntigravity.map(({ group, hooks }) => {
                    const expanded =
                      hasActiveHookFilter || expandedAntigravityGroups.has(group.name);
                    const eventSummary = summarizeEvents(
                      hooks.length > 0 ? hooks.map((h) => h.event) : group.events,
                    );
                    return (
                      <div key={group.name} className="divide-y divide-border/40">
                        <div className="flex items-center justify-between gap-3 px-3 py-2.5 sm:px-4">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => toggleAntigravityExpanded(group.name)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-start"
                          >
                            {expanded ? (
                              <ChevronDownIcon
                                aria-hidden
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                            ) : (
                              <ChevronRightIcon
                                aria-hidden
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                            )}
                            <WebhookIcon
                              aria-hidden
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-sm font-medium text-foreground">
                                  {group.name}
                                </span>
                                {group.origin === "system" ? (
                                  <Badge size="sm" variant="warning">
                                    <ShieldAlertIcon aria-hidden className="size-3" />
                                    {gt`System`}
                                  </Badge>
                                ) : (
                                  <Badge size="sm" variant="secondary">
                                    {gt`User`}
                                  </Badge>
                                )}
                                {!group.enabled ? (
                                  <Badge size="sm" variant="outline">
                                    {gt`Disabled`}
                                  </Badge>
                                ) : null}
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
                              {eventSummary ? (
                                <p className="truncate font-mono text-2xs text-muted-foreground/80">
                                  {eventSummary}
                                </p>
                              ) : null}
                            </div>
                          </button>

                          <div className="flex shrink-0 items-center gap-2">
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

                        {expanded ? (
                          hooks.length === 0 ? (
                            <div className="bg-muted/15 px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
                              {gt`No hook commands in this group.`}
                            </div>
                          ) : (
                            <div className="divide-y divide-border/40 bg-muted/15">
                              {hooks.map((hook) => (
                                <HookRow
                                  key={hook.id}
                                  hook={hook}
                                  showEventBadge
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
                          )
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </SettingsSection>
          ) : null}

          {showClaudeSection ? (
            <SettingsSection
              id="claude-hooks"
              title={gt`Claude Code`}
              headerAction={
                groupedClaude.length > 0 && !hasActiveHookFilter ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      setExpandedClaudeEvents(
                        allClaudeExpanded
                          ? new Set()
                          : new Set(groupedClaude.map((item) => item.event)),
                      )
                    }
                  >
                    {allClaudeExpanded ? gt`Collapse all` : gt`Expand all`}
                  </Button>
                ) : null
              }
            >
              {snapshot.claude.parseError ? (
                <div className="border-b border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs text-destructive sm:px-4">
                  {gt`Claude settings.json could not be parsed. Fix syntax errors before editing.`}
                </div>
              ) : null}

              {groupedClaude.length === 0 ? (
                <SettingsRow
                  title={
                    hasActiveHookFilter
                      ? gt`No Claude Code hooks match the current filter`
                      : gt`No Claude Code hooks configured`
                  }
                  description={
                    hasActiveHookFilter
                      ? gt`Try a different filter term or event.`
                      : gt`Hooks configured under ~/.claude/settings.json appear here.`
                  }
                />
              ) : (
                <div className="divide-y divide-border/50">
                  {groupedClaude.map(({ event, hooks }) => {
                    const expanded = hasActiveHookFilter || expandedClaudeEvents.has(event);
                    const systemCount = hooks.filter((h) => h.origin === "system").length;
                    const userCount = hooks.length - systemCount;
                    const matchersSummary = summarizeEvents(
                      hooks.map((h) => h.matcher ?? "").filter((matcher) => matcher.length > 0),
                    );
                    return (
                      <div key={event} className="divide-y divide-border/40">
                        <div className="flex items-center justify-between gap-3 px-3 py-2.5 sm:px-4">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => toggleClaudeExpanded(event)}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-start"
                          >
                            {expanded ? (
                              <ChevronDownIcon
                                aria-hidden
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                            ) : (
                              <ChevronRightIcon
                                aria-hidden
                                className="size-4 shrink-0 text-muted-foreground"
                              />
                            )}
                            <WebhookIcon
                              aria-hidden
                              className="size-4 shrink-0 text-muted-foreground"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-sm font-medium text-foreground">
                                  {event}
                                </span>
                                {userCount > 0 ? (
                                  <Badge size="sm" variant="secondary">
                                    {gt`User`}
                                  </Badge>
                                ) : null}
                                {systemCount > 0 ? (
                                  <Badge size="sm" variant="warning">
                                    <ShieldAlertIcon aria-hidden className="size-3" />
                                    {gt`System`}
                                  </Badge>
                                ) : null}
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
                              {matchersSummary ? (
                                <p className="truncate font-mono text-2xs text-muted-foreground/80">
                                  {matchersSummary}
                                </p>
                              ) : null}
                            </div>
                          </button>
                        </div>

                        {expanded ? (
                          <div className="divide-y divide-border/40 bg-muted/15">
                            {hooks.map((hook) => (
                              <HookRow
                                key={hook.id}
                                hook={hook}
                                showEventBadge={false}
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
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </SettingsSection>
          ) : null}

          {showWorkflowsSection ? (
            <SettingsSection
              id="agent-workflows"
              title={gt`Agent workflows`}
              description={gt`Reusable Python workflow scripts run via run_workflow.`}
            >
              {filteredWorkflows.length === 0 ? (
                <SettingsRow
                  title={
                    normalizedQuery
                      ? gt`No workflows match the current search`
                      : gt`No workflows found in ~/.agents/workflows yet`
                  }
                  description={
                    normalizedQuery
                      ? gt`Try a different search term.`
                      : gt`Create a Python workflow script to orchestrate multi-step agent reviews or pipelines.`
                  }
                  control={
                    !normalizedQuery && canEdit ? (
                      <Button size="sm" variant="outline" onClick={openCreateWorkflow}>
                        <PlusIcon aria-hidden className="size-3.5" />
                        {gt`New workflow`}
                      </Button>
                    ) : null
                  }
                />
              ) : (
                <div className="divide-y divide-border/50">
                  {filteredWorkflows.map((wf) => {
                    const removeArmed = armedDeleteKey === `wf:${wf.name}`;
                    return (
                      <div
                        key={wf.name}
                        className="flex items-center justify-between gap-3 px-3 py-2.5 sm:px-4"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <FileCode2Icon
                            aria-hidden
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-sm font-medium text-foreground">
                                {wf.name}
                              </span>
                              <Badge size="sm" variant="outline">
                                {formatBytes(wf.sizeBytes)}
                              </Badge>
                            </div>
                            {wf.description ? (
                              <p className="truncate text-xs text-muted-foreground">
                                {wf.description}
                              </p>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            disabled={busy}
                            aria-label={
                              canEdit
                                ? gt`Edit ${{ name: wf.name }}`
                                : gt`View ${{ name: wf.name }}`
                            }
                            onClick={() => void openWorkflowEditor(wf)}
                          >
                            {canEdit ? (
                              <PencilIcon aria-hidden className="size-3.5" />
                            ) : (
                              <EyeIcon aria-hidden className="size-3.5" />
                            )}
                          </Button>
                          {removeArmed ? (
                            <Button
                              variant="destructive"
                              size="xs"
                              disabled={!canEdit || busy}
                              onClick={() => void handleDeleteWorkflow(wf.name)}
                            >
                              {gt`Remove?`}
                            </Button>
                          ) : (
                            <Button
                              variant="ghost-destructive"
                              size="icon-xs"
                              disabled={!canEdit || busy}
                              aria-label={gt`Remove ${{ name: wf.name }}`}
                              onClick={() => void handleDeleteWorkflow(wf.name)}
                            >
                              <Trash2Icon aria-hidden className="size-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </SettingsSection>
          ) : null}

          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground">
            <span>{gt`Files:`}</span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className={
                  snapshot.antigravity.parseError
                    ? "size-1.5 shrink-0 rounded-full bg-destructive"
                    : snapshot.antigravity.exists
                      ? "size-1.5 shrink-0 rounded-full bg-success"
                      : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                }
              />
              <span>{gt`Antigravity`}</span>
              <code className="font-mono text-2xs">{snapshot.antigravity.path}</code>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className={
                  snapshot.claude.parseError
                    ? "size-1.5 shrink-0 rounded-full bg-destructive"
                    : snapshot.claude.exists
                      ? "size-1.5 shrink-0 rounded-full bg-success"
                      : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                }
              />
              <span>{gt`Claude Code`}</span>
              <code className="font-mono text-2xs">{snapshot.claude.path}</code>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className={
                  snapshot.workflows.length > 0
                    ? "size-1.5 shrink-0 rounded-full bg-success"
                    : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                }
              />
              <span>{gt`Workflows`}</span>
              <code className="font-mono text-2xs">{snapshot.workflowsDir}</code>
            </span>
          </p>
        </>
      )}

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
  showEventBadge,
  canEdit,
  busy,
  armedDelete,
  onEdit,
  onDelete,
}: {
  readonly hook: HookCommandEntry;
  readonly showEventBadge: boolean;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly armedDelete: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const fullCommand =
    hook.args.length > 0 ? `${hook.command} ${hook.args.join(" ")}` : hook.command;
  const hasMetadata =
    showEventBadge ||
    (hook.matcher !== null && hook.matcher.length > 0) ||
    (hook.harness === "claude" && hook.origin === "system") ||
    hook.timeout !== null;

  return (
    <div className="flex items-start justify-between gap-3 py-2 ps-9 pe-3 sm:ps-10 sm:pe-4">
      <div className="min-w-0 flex-1 space-y-1">
        {hasMetadata ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {showEventBadge ? (
              <Badge size="sm" variant="outline">
                {hook.event}
              </Badge>
            ) : null}
            {hook.matcher !== null && hook.matcher.length > 0 ? (
              <Badge size="sm" variant="secondary">
                {hook.matcher}
              </Badge>
            ) : null}
            {hook.harness === "claude" && hook.origin === "system" ? (
              <Badge size="sm" variant="warning">
                <ShieldAlertIcon aria-hidden className="size-3" />
                {gt`System`}
              </Badge>
            ) : null}
            {hook.timeout !== null ? (
              <span className="font-mono text-2xs text-muted-foreground">{`${hook.timeout}s`}</span>
            ) : null}
          </div>
        ) : null}
        <p className="break-all font-mono text-2xs leading-relaxed text-muted-foreground">
          {fullCommand}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!canEdit || busy}
          aria-label={gt`Edit ${{ event: hook.event }}`}
          onClick={onEdit}
        >
          <PencilIcon aria-hidden className="size-3.5" />
        </Button>
        {armedDelete ? (
          <Button variant="destructive" size="xs" disabled={!canEdit || busy} onClick={onDelete}>
            {gt`Remove?`}
          </Button>
        ) : (
          <Button
            variant="ghost-destructive"
            size="icon-xs"
            disabled={!canEdit || busy}
            aria-label={gt`Remove ${{ event: hook.event }}`}
            onClick={onDelete}
          >
            <Trash2Icon aria-hidden className="size-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}

function BuiltinGuardrailsSection({
  status,
  canEdit,
  busy,
  onSync,
}: {
  readonly status: BuiltinGuardrailsStatus;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly onSync: (input: HooksWorkflowsSyncBuiltinGuardsInput) => void;
}) {
  const gt = useGT();
  const anyInstalled = status.antigravity.installed || status.claude.installed;
  const fullyUpToDate =
    status.runnerInstalled &&
    status.runnerUpToDate &&
    status.antigravity.installed &&
    status.antigravity.upToDate &&
    status.claude.installed &&
    status.claude.upToDate;

  const toggleGuard = (id: BuiltinGuardId, enabled: boolean) => {
    onSync({ action: "update", guards: { [id]: enabled } });
  };

  return (
    <SettingsSection
      id="harpia-builtin-guardrails"
      title={gt`Harpia Built-in Guardrails`}
      description={gt`Deterministic cross-harness hooks managed by Harpia for Claude Code and Antigravity.`}
      headerAction={
        <div className="flex flex-wrap items-center gap-2">
          {fullyUpToDate ? (
            <Badge size="sm" variant="secondary">
              <ShieldCheckIcon aria-hidden className="size-3" />
              {gt`Active`}
            </Badge>
          ) : anyInstalled ? (
            <Badge size="sm" variant="warning">
              {gt`Update available`}
            </Badge>
          ) : (
            <Badge size="sm" variant="outline">
              {gt`Not installed`}
            </Badge>
          )}
          {canEdit ? (
            <>
              {!fullyUpToDate ? (
                <Button size="sm" disabled={busy} onClick={() => onSync({ action: "install" })}>
                  {anyInstalled ? gt`Update guardrails` : gt`Install guardrails`}
                </Button>
              ) : null}
              {anyInstalled ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => onSync({ action: "uninstall" })}
                >
                  {gt`Uninstall`}
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      }
    >
      <SettingsRow
        title={gt`Secret & .env Shield`}
        description={gt`Blocks agents from reading or printing .env files, SSH keys, and credentials across file tools and shell commands. Safe key-name inspection stays available via env-keys.mjs.`}
        control={
          <Switch
            aria-label={gt`Toggle Secret & .env Shield`}
            checked={status.guards.secretShield}
            disabled={!canEdit || busy}
            onCheckedChange={(checked) => toggleGuard("secretShield", checked)}
          />
        }
      />
      <SettingsRow
        title={gt`Primary Checkout Guard`}
        description={gt`Blocks direct file edits on primary main or master checkouts and raw git worktree add commands so agents stay in Harpia-managed worktrees.`}
        control={
          <Switch
            aria-label={gt`Toggle Primary Checkout Guard`}
            checked={status.guards.mainCheckout}
            disabled={!canEdit || busy}
            onCheckedChange={(checked) => toggleGuard("mainCheckout", checked)}
          />
        }
      />
      <SettingsRow
        title={gt`Test Tamper Guard`}
        description={gt`Blocks adding .skip, .only, .todo, xit, @ts-nocheck, or eslint-disable to test files on edit and verifies dirty test diffs before a turn ends.`}
        control={
          <Switch
            aria-label={gt`Toggle Test Tamper Guard`}
            checked={status.guards.testTamper}
            disabled={!canEdit || busy}
            onCheckedChange={(checked) => toggleGuard("testTamper", checked)}
          />
        }
      />
      <SettingsRow
        title={gt`Project Stop Verification Gate`}
        description={gt`Runs stopGate.command from harpia.json or .trust-pyramid/config.json once before an agent stops when the repository changed. Inert when unconfigured.`}
        control={
          <Switch
            aria-label={gt`Toggle Project Stop Verification Gate`}
            checked={status.guards.stopGate}
            disabled={!canEdit || busy}
            onCheckedChange={(checked) => toggleGuard("stopGate", checked)}
          />
        }
      />
      <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs text-muted-foreground sm:px-4">
        <Badge size="sm" variant={status.antigravity.upToDate ? "secondary" : "outline"}>
          {status.antigravity.installed
            ? status.antigravity.upToDate
              ? gt`Antigravity: active`
              : gt`Antigravity: outdated`
            : gt`Antigravity: not installed`}
        </Badge>
        <Badge size="sm" variant={status.claude.upToDate ? "secondary" : "outline"}>
          {status.claude.installed
            ? status.claude.upToDate
              ? gt`Claude Code: active`
              : gt`Claude Code: outdated`
            : gt`Claude Code: not installed`}
        </Badge>
      </div>
    </SettingsSection>
  );
}
