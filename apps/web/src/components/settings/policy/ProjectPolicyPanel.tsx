import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  PolicyActionKind,
  PolicyApprovalId,
  PolicyDecision,
  PolicyGuardHookKind,
  PolicyRule,
  PolicyScope,
} from "@harpia/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useProjects } from "../../../state/entities";
import { projectPolicyEnvironment } from "../../../state/projectPolicy";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

interface RuleDraft {
  readonly id?: PolicyRule["id"];
  readonly name: string;
  readonly scope: PolicyScope;
  readonly scopeKey: string;
  readonly actionKind: PolicyActionKind;
  readonly pattern: string;
  readonly decision: PolicyDecision;
  readonly priority: string;
  readonly reason: string;
  readonly enabled: boolean;
}

const DEFAULT_RULE_DRAFT: RuleDraft = {
  name: "",
  scope: "global",
  scopeKey: "",
  actionKind: "git_mutation",
  pattern: "git push --force*",
  decision: "deny",
  priority: "100",
  reason: "",
  enabled: true,
};

const GUARD_HOOK_KINDS: readonly PolicyGuardHookKind[] = ["pre-push", "pre-commit", "post-merge"];

function ProjectGuardHookRow({
  environmentId,
  projectTitle,
  workspaceRoot,
  repoPaths,
  canEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectTitle: string;
  readonly workspaceRoot: string;
  readonly repoPaths?: ReadonlyArray<string>;
  readonly canEdit: boolean;
}) {
  const gt = useGT();
  const statusQuery = useEnvironmentQuery(
    projectPolicyEnvironment.guardHookStatus({
      environmentId,
      input: {
        repoPath: workspaceRoot,
        ...(repoPaths ? { repoPaths } : {}),
      },
    }),
  );
  const installHook = useAtomCommand(projectPolicyEnvironment.installGuardHook, {
    reportFailure: false,
  });
  const uninstallHook = useAtomCommand(projectPolicyEnvironment.uninstallGuardHook, {
    reportFailure: false,
  });
  const [busyTarget, setBusyTarget] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const status = statusQuery.data;
  const repositories =
    status?.isMultiRoot && status.repositories && status.repositories.length > 0
      ? status.repositories
      : null;

  const handleInstall = (
    targetRepoPath: string,
    force: boolean,
    includeTrackedRepoPaths: boolean,
  ) => {
    setBusyTarget(targetRepoPath);
    void installHook({
      environmentId,
      input: {
        repoPath: targetRepoPath,
        ...(includeTrackedRepoPaths && repoPaths ? { repoPaths } : {}),
        force,
      },
    }).then((result) => {
      setBusyTarget(null);
      if (result._tag === "Success") {
        statusQuery.refresh();
        toastManager.add({
          type: "success",
          title: gt`Policy guard hooks installed`,
          description: targetRepoPath,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Unable to install guard hooks`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleUninstall = (targetRepoPath: string, includeTrackedRepoPaths: boolean) => {
    setBusyTarget(targetRepoPath);
    void uninstallHook({
      environmentId,
      input: {
        repoPath: targetRepoPath,
        ...(includeTrackedRepoPaths && repoPaths ? { repoPaths } : {}),
      },
    }).then((result) => {
      setBusyTarget(null);
      if (result._tag === "Success") {
        statusQuery.refresh();
        toastManager.add({
          type: "success",
          title: gt`Policy guard hooks removed`,
          description: targetRepoPath,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Unable to remove guard hooks`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const renderHookBadges = (
    entries: ReadonlyArray<{
      readonly kind: PolicyGuardHookKind;
      readonly entry: {
        readonly installed: boolean;
        readonly managedByHarpia: boolean;
        readonly upToDate: boolean;
      };
    }>,
  ) =>
    entries.map(({ kind, entry }) => {
      const variant: "secondary" | "success" | "warning" =
        entry.managedByHarpia && entry.upToDate
          ? "success"
          : entry.managedByHarpia || entry.installed
            ? "warning"
            : "secondary";
      const detail =
        entry.managedByHarpia && entry.upToDate
          ? gt`active`
          : entry.managedByHarpia
            ? gt`update`
            : entry.installed
              ? gt`custom`
              : gt`off`;
      return (
        <Badge key={kind} variant={variant}>
          {`${kind}: ${detail}`}
        </Badge>
      );
    });

  if (repositories !== null) {
    const activeCount = repositories.filter((repo) =>
      GUARD_HOOK_KINDS.every(
        (kind) => repo.hooks[kind].managedByHarpia && repo.hooks[kind].upToDate,
      ),
    ).length;
    const anyRepoManaged = repositories.some((repo) =>
      GUARD_HOOK_KINDS.some((kind) => repo.hooks[kind].managedByHarpia),
    );
    const anyRepoCustom = repositories.some((repo) =>
      GUARD_HOOK_KINDS.some(
        (kind) => repo.hooks[kind].installed && !repo.hooks[kind].managedByHarpia,
      ),
    );
    const allReposUpToDate = activeCount === repositories.length;

    let multiRootLabel = gt`${{ active: activeCount }}/${{ total: repositories.length }} active`;
    let multiRootVariant: "secondary" | "success" | "warning" = "secondary";
    if (allReposUpToDate) {
      multiRootVariant = "success";
    } else if (activeCount > 0) {
      multiRootVariant = "warning";
    } else if (anyRepoManaged) {
      multiRootLabel = gt`Update available`;
      multiRootVariant = "warning";
    } else if (anyRepoCustom) {
      multiRootLabel = gt`Custom hook present`;
      multiRootVariant = "warning";
    }

    return (
      <SettingsRow
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span>{projectTitle}</span>
            <Badge variant="outline">
              {gt`Multi-root (${plural(
                { count: repositories.length },
                {
                  one: part`${{ count: repositories.length }} repo`,
                  other: part`${{ count: repositories.length }} repos`,
                },
              )})`}
            </Badge>
          </span>
        }
        description={workspaceRoot}
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={multiRootVariant}>{multiRootLabel}</Badge>
            <Button
              size="xs"
              variant="ghost"
              aria-expanded={expanded}
              onClick={() => setExpanded((current) => !current)}
            >
              {expanded ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
              {expanded ? <T>Hide repos</T> : <T>Show repos</T>}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!canEdit || busyTarget !== null || allReposUpToDate}
              onClick={() => handleInstall(workspaceRoot, false, true)}
            >
              {anyRepoManaged ? <T>Update hooks</T> : <T>Install hooks</T>}
            </Button>
            {anyRepoCustom ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || busyTarget !== null}
                onClick={() => handleInstall(workspaceRoot, true, true)}
              >
                <T>Replace hooks</T>
              </Button>
            ) : null}
            {anyRepoManaged ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || busyTarget !== null}
                onClick={() => handleUninstall(workspaceRoot, true)}
              >
                <T>Remove hooks</T>
              </Button>
            ) : null}
          </div>
        }
      >
        {expanded ? (
          <div className="mt-2 space-y-2 border-t border-border/60 pt-2.5 pb-2">
            {repositories.map((repo) => {
              const repoEntries = GUARD_HOOK_KINDS.map((kind) => ({
                kind,
                entry: repo.hooks[kind],
              }));
              const repoHasManaged = repoEntries.some(({ entry }) => entry.managedByHarpia);
              const repoHasCustom = repoEntries.some(
                ({ entry }) => entry.installed && !entry.managedByHarpia,
              );
              const repoAllUpToDate = repoEntries.every(
                ({ entry }) => entry.managedByHarpia && entry.upToDate,
              );
              return (
                <div
                  key={repo.repoPath}
                  className="flex flex-col gap-2 rounded-lg bg-muted/30 px-3 py-2 @min-[32rem]/settings-row:flex-row @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:justify-between"
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-foreground">{repo.name}</div>
                    <div className="truncate text-xs text-muted-foreground">{repo.repoPath}</div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {renderHookBadges(repoEntries)}
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit || busyTarget !== null || repoAllUpToDate}
                      onClick={() => handleInstall(repo.repoPath, false, false)}
                    >
                      {repoHasManaged ? <T>Update</T> : <T>Install</T>}
                    </Button>
                    {repoHasCustom ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canEdit || busyTarget !== null}
                        onClick={() => handleInstall(repo.repoPath, true, false)}
                      >
                        <T>Replace</T>
                      </Button>
                    ) : null}
                    {repoHasManaged ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canEdit || busyTarget !== null}
                        onClick={() => handleUninstall(repo.repoPath, false)}
                      >
                        <T>Remove</T>
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </SettingsRow>
    );
  }

  const hookEntries = status?.hooks
    ? GUARD_HOOK_KINDS.map((kind) => ({ kind, entry: status.hooks![kind] }))
    : null;
  const hasAnyManaged =
    hookEntries !== null
      ? hookEntries.some(({ entry }) => entry.managedByHarpia)
      : (status?.managedByHarpia ?? false);
  const hasAnyCustom =
    hookEntries !== null
      ? hookEntries.some(({ entry }) => entry.installed && !entry.managedByHarpia)
      : Boolean(status?.installed && !status.managedByHarpia);
  const allUpToDate =
    hookEntries !== null
      ? hookEntries.every(({ entry }) => entry.managedByHarpia && entry.upToDate)
      : Boolean(status?.managedByHarpia && status.upToDate);

  let statusLabel = gt`Checking...`;
  let statusVariant: "secondary" | "success" | "warning" = "secondary";
  if (status) {
    if (!status.isGitRepo) {
      statusLabel = gt`Not a Git repo`;
    } else if (allUpToDate) {
      statusLabel = gt`Active`;
      statusVariant = "success";
    } else if (hasAnyManaged) {
      statusLabel = gt`Update available`;
      statusVariant = "warning";
    } else if (hasAnyCustom) {
      statusLabel = gt`Custom hook present`;
      statusVariant = "warning";
    } else {
      statusLabel = gt`Not installed`;
    }
  }

  return (
    <SettingsRow
      title={projectTitle}
      description={workspaceRoot}
      control={
        <div className="flex flex-wrap items-center gap-2">
          {hookEntries && status?.isGitRepo ? (
            renderHookBadges(hookEntries)
          ) : (
            <Badge variant={statusVariant}>{statusLabel}</Badge>
          )}
          {status?.isGitRepo ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || busyTarget !== null || allUpToDate}
                onClick={() => handleInstall(workspaceRoot, false, true)}
              >
                {hasAnyManaged ? <T>Update hooks</T> : <T>Install hooks</T>}
              </Button>
              {hasAnyCustom ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || busyTarget !== null}
                  onClick={() => handleInstall(workspaceRoot, true, true)}
                >
                  <T>Replace hooks</T>
                </Button>
              ) : null}
              {hasAnyManaged ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || busyTarget !== null}
                  onClick={() => handleUninstall(workspaceRoot, true)}
                >
                  <T>Remove hooks</T>
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      }
    />
  );
}

export function ProjectPolicyPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );

  const hasEditPermission = useAtomValue(
    projectPolicyEnvironment.upsertRule.permissionAtom(environmentId),
  );

  const snapshotQuery = useEnvironmentQuery(
    projectPolicyEnvironment.snapshot({ environmentId, input: {} }),
  );
  const canEdit = hasEditPermission && snapshotQuery.data?.integrity?.valid !== false;
  const upsertRule = useAtomCommand(projectPolicyEnvironment.upsertRule, { reportFailure: false });
  const deleteRule = useAtomCommand(projectPolicyEnvironment.deleteRule, { reportFailure: false });
  const updatePeerGuard = useAtomCommand(projectPolicyEnvironment.updatePeerGuard, {
    reportFailure: false,
  });
  const decideApproval = useAtomCommand(projectPolicyEnvironment.decideApproval, {
    reportFailure: false,
  });

  const [ruleDialogOpen, setRuleDialogOpen] = useState(false);
  const [draft, setDraft] = useState<RuleDraft>(DEFAULT_RULE_DRAFT);
  const [savingRule, setSavingRule] = useState(false);
  const [prefixInput, setPrefixInput] = useState<string | null>(null);
  const [savingPrefixes, setSavingPrefixes] = useState(false);

  const snapshot = snapshotQuery.data;
  const peerGuard = snapshot?.peerGuard;
  const displayedPrefixes =
    prefixInput ?? (peerGuard ? peerGuard.protectedSettingPrefixes.join(", ") : "");

  const actionKindLabel = (kind: PolicyActionKind): string => {
    switch (kind) {
      case "file_write":
        return gt`File write`;
      case "shell_exec":
        return gt`Shell execution`;
      case "git_mutation":
        return gt`Git mutation`;
      case "network_access":
        return gt`Network access`;
      case "peer_delegation":
        return gt`Peer delegation`;
      case "peer_message":
        return gt`Peer message`;
      case "critical_setting":
        return gt`Critical setting`;
    }
  };

  const decisionLabel = (decision: PolicyDecision): string => {
    switch (decision) {
      case "allow":
        return gt`Allow`;
      case "ask":
        return gt`Ask approval`;
      case "deny":
        return gt`Deny`;
    }
  };

  const scopeLabel = (scope: PolicyScope): string =>
    scope === "project" ? gt`Project` : gt`Global`;

  const decisionBadgeVariant = (decision: PolicyDecision): "success" | "warning" | "error" => {
    switch (decision) {
      case "allow":
        return "success";
      case "ask":
        return "warning";
      case "deny":
        return "error";
    }
  };

  const openNewRuleDialog = () => {
    setDraft(DEFAULT_RULE_DRAFT);
    setRuleDialogOpen(true);
  };

  const openEditRuleDialog = (rule: PolicyRule) => {
    setDraft({
      id: rule.id,
      name: rule.name,
      scope: rule.scope,
      scopeKey: rule.scopeKey ?? "",
      actionKind: rule.actionKind,
      pattern: rule.pattern,
      decision: rule.decision,
      priority: String(rule.priority),
      reason: rule.reason ?? "",
      enabled: rule.enabled,
    });
    setRuleDialogOpen(true);
  };

  const handleSaveRule = () => {
    const trimmedName = draft.name.trim();
    const trimmedPattern = draft.pattern.trim();
    if (!trimmedName || !trimmedPattern) {
      toastManager.add({
        type: "error",
        title: gt`Rule name and pattern are required`,
      });
      return;
    }
    if (draft.scope === "project" && !draft.scopeKey.trim()) {
      toastManager.add({
        type: "error",
        title: gt`Select a project for project-scoped rules`,
      });
      return;
    }
    const parsedPriority = Number.parseInt(draft.priority, 10);
    const priority = Number.isFinite(parsedPriority) ? parsedPriority : 100;

    setSavingRule(true);
    void upsertRule({
      environmentId,
      input: {
        ...(draft.id ? { id: draft.id } : {}),
        name: trimmedName,
        scope: draft.scope,
        scopeKey: draft.scope === "project" ? draft.scopeKey.trim() : null,
        actionKind: draft.actionKind,
        pattern: trimmedPattern,
        decision: draft.decision,
        priority,
        enabled: draft.enabled,
        ...(draft.reason.trim() ? { reason: draft.reason.trim() } : {}),
      },
    }).then((result) => {
      setSavingRule(false);
      if (result._tag === "Success") {
        setRuleDialogOpen(false);
        toastManager.add({
          type: "success",
          title: draft.id ? gt`Policy rule updated` : gt`Policy rule created`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save policy rule`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleToggleRule = (rule: PolicyRule, enabled: boolean) => {
    void upsertRule({
      environmentId,
      input: {
        id: rule.id,
        name: rule.name,
        scope: rule.scope,
        scopeKey: rule.scopeKey,
        actionKind: rule.actionKind,
        pattern: rule.pattern,
        decision: rule.decision,
        priority: rule.priority,
        enabled,
        ...(rule.reason ? { reason: rule.reason } : {}),
      },
    });
  };

  const handleDeleteRule = (rule: PolicyRule) => {
    void deleteRule({
      environmentId,
      input: { id: rule.id },
    }).then((result) => {
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Policy rule deleted`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to delete policy rule`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleTogglePeerGuardField = (
    patch: Partial<{
      enabled: boolean;
      blockPrivilegeEscalation: boolean;
      blockDestructiveGitDelegation: boolean;
      requireApprovalForRemotePeer: boolean;
    }>,
  ) => {
    void updatePeerGuard({
      environmentId,
      input: patch,
    }).then((result) => {
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Failed to update Peer Guard`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSavePrefixes = () => {
    const prefixes = displayedPrefixes
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (prefixes.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`At least one protected setting prefix is required`,
      });
      return;
    }
    setSavingPrefixes(true);
    void updatePeerGuard({
      environmentId,
      input: { protectedSettingPrefixes: prefixes },
    }).then((result) => {
      setSavingPrefixes(false);
      if (result._tag === "Success") {
        setPrefixInput(null);
        toastManager.add({
          type: "success",
          title: gt`Protected setting prefixes saved`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to update protected setting prefixes`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleDecideApproval = (id: PolicyApprovalId, decision: "approved" | "denied") => {
    void decideApproval({
      environmentId,
      input: { id, decision },
    }).then((result) => {
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: decision === "approved" ? gt`Approval granted` : gt`Approval denied`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Unable to process approval`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const selectedProjectLabel =
    projects.find((project) => project.id === draft.scopeKey)?.title ?? gt`Choose project`;

  return (
    <>
      <SettingsSection
        {...searchableSetting("policy-guardrails")}
        title={gt`Project policy & guardrails`}
        description={gt`Enforce action rules, Peer Guard checks, approval gates, and Git guard hooks across agents.`}
        titleAction={
          <div className="flex items-center gap-2">
            {snapshot?.integrity ? (
              <Badge
                size="sm"
                variant={
                  !snapshot.integrity.valid
                    ? "destructive"
                    : snapshot.integrity.signed
                      ? "success"
                      : "secondary"
                }
              >
                {!snapshot.integrity.valid
                  ? gt`Tampered (Fail-Closed)`
                  : snapshot.integrity.signed
                    ? gt`Signed (${{ alg: snapshot.integrity.signingAlg ?? "hybrid" }})`
                    : gt`Unsigned (legacy)`}
              </Badge>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              onClick={() => snapshotQuery.refresh()}
              disabled={snapshotQuery.isPending}
            >
              <RefreshCwIcon className="size-3.5" />
              <T>Refresh</T>
            </Button>
            <Button
              size="xs"
              onClick={openNewRuleDialog}
              disabled={!canEdit || snapshot?.integrity?.valid === false}
            >
              <PlusIcon className="size-3.5" />
              <T>Add rule</T>
            </Button>
          </div>
        }
      >
        {snapshot?.integrity?.valid === false ? (
          <div className="mx-4 mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {snapshot.integrity.tamperedReason ??
              gt`Policy state integrity verification failed. Actions are denied (fail-closed) until resolved.`}
          </div>
        ) : null}
        {snapshotQuery.error ? (
          <SettingsRow title={gt`Unable to load policy`} description={snapshotQuery.error} />
        ) : null}

        {snapshot && snapshot.pendingApprovals.length > 0 ? (
          <div {...searchableSetting("policy-approvals")}>
            {snapshot.pendingApprovals.map((approval) => (
              <SettingsRow
                key={approval.id}
                title={
                  <span className="flex items-center gap-2">
                    <ShieldAlertIcon className="size-4 text-warning" />
                    <span>{approval.target}</span>
                    <Badge variant="warning">{actionKindLabel(approval.actionKind)}</Badge>
                  </span>
                }
                description={approval.detail ?? `${approval.actor} (${approval.id})`}
                control={
                  <div className="flex items-center gap-2">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit}
                      onClick={() => handleDecideApproval(approval.id, "denied")}
                    >
                      <XIcon className="size-3.5" />
                      <T>Deny</T>
                    </Button>
                    <Button
                      size="xs"
                      disabled={!canEdit}
                      onClick={() => handleDecideApproval(approval.id, "approved")}
                    >
                      <CheckIcon className="size-3.5" />
                      <T>Approve</T>
                    </Button>
                  </div>
                }
              />
            ))}
          </div>
        ) : (
          <SettingsRow
            {...searchableSetting("policy-approvals")}
            title={gt`Pending approvals`}
            description={gt`No actions are currently waiting for policy approval.`}
            control={
              <Badge variant="secondary">
                <T>0 pending</T>
              </Badge>
            }
          />
        )}
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("policy-rules")}
        title={gt`Policy rules`}
        description={gt`Rules match glob wildcards (*, ?), prefix boundaries, or contains:<text>. Higher priority rules run first.`}
      >
        {snapshot && snapshot.rules.length > 0 ? (
          snapshot.rules.map((rule) => {
            const projectTitle =
              rule.scope === "project"
                ? (projects.find((item) => item.id === rule.scopeKey)?.title ?? rule.scopeKey)
                : null;
            return (
              <SettingsRow
                key={rule.id}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{rule.name}</span>
                    <Badge variant={decisionBadgeVariant(rule.decision)}>
                      {decisionLabel(rule.decision)}
                    </Badge>
                    <Badge variant="outline">{actionKindLabel(rule.actionKind)}</Badge>
                    <Badge variant="secondary">
                      {projectTitle ? `${gt`Project`}: ${projectTitle}` : gt`Global`}
                    </Badge>
                  </span>
                }
                description={
                  rule.reason
                    ? `${rule.pattern} (${gt`priority`} ${rule.priority}) - ${rule.reason}`
                    : `${rule.pattern} (${gt`priority`} ${rule.priority})`
                }
                control={
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={rule.enabled}
                      disabled={!canEdit}
                      onCheckedChange={(checked) => handleToggleRule(rule, checked)}
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit}
                      onClick={() => openEditRuleDialog(rule)}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!canEdit}
                      onClick={() => handleDeleteRule(rule)}
                      aria-label={gt`Delete rule`}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                }
              />
            );
          })
        ) : (
          <SettingsRow
            title={gt`No custom policy rules`}
            description={gt`Add a global or project rule to allow, deny, or require approval for specific paths, commands, or Git mutations.`}
          />
        )}
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("policy-peer-guard")}
        title={gt`Peer Guard & critical settings`}
        description={gt`Built-in guardrails enforced on agent delegation and non-user edits to sensitive configuration namespaces.`}
      >
        <SettingsRow
          title={gt`Enable Peer Guard`}
          description={gt`Inspect delegated subagent and peer tasks before execution.`}
          control={
            <Switch
              checked={peerGuard?.enabled ?? true}
              disabled={!canEdit || !peerGuard}
              onCheckedChange={(checked) => handleTogglePeerGuardField({ enabled: checked })}
            />
          }
        />
        <SettingsRow
          title={gt`Block privilege escalation`}
          description={gt`Deny delegations requesting full-access when the calling thread runs in a restricted mode.`}
          control={
            <Switch
              checked={peerGuard?.blockPrivilegeEscalation ?? true}
              disabled={!canEdit || !peerGuard || !peerGuard.enabled}
              onCheckedChange={(checked) =>
                handleTogglePeerGuardField({ blockPrivilegeEscalation: checked })
              }
            />
          }
        />
        <SettingsRow
          title={gt`Block destructive Git delegation`}
          description={gt`Deny delegated tasks containing force pushes, hard resets, branch -D on main/master, or --no-verify.`}
          control={
            <Switch
              checked={peerGuard?.blockDestructiveGitDelegation ?? true}
              disabled={!canEdit || !peerGuard || !peerGuard.enabled}
              onCheckedChange={(checked) =>
                handleTogglePeerGuardField({ blockDestructiveGitDelegation: checked })
              }
            />
          }
        />
        <SettingsRow
          title={gt`Require approval for remote peers`}
          description={gt`Queue an approval request before delegating a task to a linked remote environment.`}
          control={
            <Switch
              checked={peerGuard?.requireApprovalForRemotePeer ?? true}
              disabled={!canEdit || !peerGuard || !peerGuard.enabled}
              onCheckedChange={(checked) =>
                handleTogglePeerGuardField({ requireApprovalForRemotePeer: checked })
              }
            />
          }
        />
        <SettingsRow
          title={gt`Protected setting prefixes`}
          description={gt`Comma-separated setting namespaces that require user approval when modified by an agent.`}
          control={
            <div className="flex items-center gap-2">
              <Input
                value={displayedPrefixes}
                disabled={!canEdit || !peerGuard}
                onChange={(event) => setPrefixInput(event.target.value)}
                placeholder={gt`policy., vault., security.`}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || savingPrefixes || prefixInput === null}
                onClick={handleSavePrefixes}
              >
                <T>Save</T>
              </Button>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("policy-hooks")}
        title={gt`Git guard hooks`}
        description={gt`Install Harpia-managed pre-push, pre-commit, and post-merge hooks to block force pushes and primary-checkout agent commits, and sweep merged worktrees.`}
        headerAction={
          <Button
            size="xs"
            variant="outline"
            render={
              <Link
                to="/settings/worktrees"
                search={{ machine: environmentId }}
                hash="storage-worktrees"
              />
            }
          >
            <T>Worktree cleanup settings</T>
          </Button>
        }
      >
        {projects.length > 0 ? (
          projects.map((project) => {
            const trackedRepoPaths = project.trackedFolders?.map((folder) => folder.path);
            return (
              <ProjectGuardHookRow
                key={project.id}
                environmentId={environmentId}
                projectTitle={project.title}
                workspaceRoot={project.workspaceRoot}
                {...(trackedRepoPaths && trackedRepoPaths.length > 0
                  ? { repoPaths: trackedRepoPaths }
                  : {})}
                canEdit={canEdit}
              />
            );
          })
        ) : (
          <SettingsRow
            title={gt`No projects registered`}
            description={gt`Add a Git project in this environment to install policy guard hooks.`}
          />
        )}
      </SettingsSection>

      {snapshot && snapshot.recentAudit.length > 0 ? (
        <SettingsSection
          title={gt`Recent policy audit`}
          description={gt`Latest policy evaluations and approval decisions recorded on this environment.`}
        >
          {snapshot.recentAudit.slice(0, 10).map((entry) => (
            <SettingsRow
              key={entry.id}
              title={
                <span className="flex flex-wrap items-center gap-2">
                  <ShieldCheckIcon className="size-3.5 text-muted-foreground" />
                  <span>{entry.target}</span>
                  <Badge variant={decisionBadgeVariant(entry.decision)}>
                    {decisionLabel(entry.decision)}
                  </Badge>
                  <Badge variant="outline">{entry.actor}</Badge>
                </span>
              }
              description={`${entry.reason} (${entry.timestamp})`}
            />
          ))}
        </SettingsSection>
      ) : null}

      <Dialog open={ruleDialogOpen} onOpenChange={setRuleDialogOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{draft.id ? <T>Edit policy rule</T> : <T>New policy rule</T>}</DialogTitle>
            <DialogDescription>
              <T>
                Define what action pattern to match and whether to allow, ask approval, or deny.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1 text-xs font-medium">
                <span>
                  <T>Rule name</T>
                </span>
                <Input
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  placeholder={gt`Block force push`}
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs font-medium">
                  <span>
                    <T>Scope</T>
                  </span>
                  <Select
                    value={draft.scope}
                    onValueChange={(value) => {
                      if (value === "global" || value === "project") {
                        setDraft({
                          ...draft,
                          scope: value,
                          scopeKey:
                            value === "project" && draft.scopeKey === ""
                              ? (projects[0]?.id ?? "")
                              : draft.scopeKey,
                        });
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>{scopeLabel(draft.scope)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="global">
                        <T>Global</T>
                      </SelectItem>
                      <SelectItem value="project">
                        <T>Project</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </label>

                <label className="flex flex-col gap-1 text-xs font-medium">
                  <span>
                    <T>Action kind</T>
                  </span>
                  <Select
                    value={draft.actionKind}
                    onValueChange={(value) => {
                      if (
                        value === "file_write" ||
                        value === "shell_exec" ||
                        value === "git_mutation" ||
                        value === "network_access" ||
                        value === "peer_delegation" ||
                        value === "peer_message" ||
                        value === "critical_setting"
                      ) {
                        setDraft({ ...draft, actionKind: value });
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>{actionKindLabel(draft.actionKind)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="file_write">{actionKindLabel("file_write")}</SelectItem>
                      <SelectItem value="shell_exec">{actionKindLabel("shell_exec")}</SelectItem>
                      <SelectItem value="git_mutation">
                        {actionKindLabel("git_mutation")}
                      </SelectItem>
                      <SelectItem value="network_access">
                        {actionKindLabel("network_access")}
                      </SelectItem>
                      <SelectItem value="peer_delegation">
                        {actionKindLabel("peer_delegation")}
                      </SelectItem>
                      <SelectItem value="peer_message">
                        {actionKindLabel("peer_message")}
                      </SelectItem>
                      <SelectItem value="critical_setting">
                        {actionKindLabel("critical_setting")}
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </label>
              </div>

              {draft.scope === "project" ? (
                <label className="flex flex-col gap-1 text-xs font-medium">
                  <span>
                    <T>Project</T>
                  </span>
                  <Select
                    value={draft.scopeKey}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        setDraft({ ...draft, scopeKey: value });
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>{selectedProjectLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {projects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </label>
              ) : null}

              <label className="flex flex-col gap-1 text-xs font-medium">
                <span>
                  <T>Pattern</T>
                </span>
                <Input
                  value={draft.pattern}
                  onChange={(event) => setDraft({ ...draft, pattern: event.target.value })}
                  placeholder={gt`git push --force* or *.env`}
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1 text-xs font-medium">
                  <span>
                    <T>Decision</T>
                  </span>
                  <Select
                    value={draft.decision}
                    onValueChange={(value) => {
                      if (value === "allow" || value === "ask" || value === "deny") {
                        setDraft({ ...draft, decision: value });
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue>{decisionLabel(draft.decision)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="allow">{decisionLabel("allow")}</SelectItem>
                      <SelectItem value="ask">{decisionLabel("ask")}</SelectItem>
                      <SelectItem value="deny">{decisionLabel("deny")}</SelectItem>
                    </SelectPopup>
                  </Select>
                </label>

                <label className="flex flex-col gap-1 text-xs font-medium">
                  <span>
                    <T>Priority</T>
                  </span>
                  <Input
                    type="number"
                    value={draft.priority}
                    onChange={(event) => setDraft({ ...draft, priority: event.target.value })}
                  />
                </label>
              </div>

              <label className="flex flex-col gap-1 text-xs font-medium">
                <span>
                  <T>Reason (optional)</T>
                </span>
                <Input
                  value={draft.reason}
                  onChange={(event) => setDraft({ ...draft, reason: event.target.value })}
                  placeholder={gt`Explain why this action is restricted`}
                />
              </label>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRuleDialogOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={savingRule} onClick={handleSaveRule}>
              {draft.id ? <T>Save changes</T> : <T>Create rule</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
