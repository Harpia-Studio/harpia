import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type EmailStatusSnapshot,
  type EnvironmentId,
  type McpGatewayServer,
  type McpServerConfig,
  type McpServerProbeResult,
  type ProjectId,
  type ServerSettings,
} from "@harpia/contracts";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@harpia/client-runtime/environment";
import { writeAgentMcpServerOff } from "@harpia/client-runtime/state/server";
import { isAgentMcpServerOff, isHarpiaMcpServer } from "@harpia/shared/agentTools";
import { Link, useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  BuildingIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  GitBranchIcon,
  LayersIcon,
  MailIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "../../lib/utils";
import { useManagedPolicy } from "../../state/managedPolicy";
import { emailEnvironment } from "../../state/email";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { HarpiaFeatureInfo, HarpiaFeatureLockup } from "../HarpiaFeature";
import { LinearIcon } from "../Icons";
import { McpSessionSignIn } from "../chat/McpSignInAction";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ManagedControl } from "../ManagedPolicy";
import { McpServerIcon } from "../McpServerIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useMcpServerDialog } from "./McpServerDialog";
import { EmailFeatureInfo, useEmailSettingsDialog } from "./EmailSettingsDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  classifyMcpServerGroup,
  configOf,
  detectBuiltinMcpOverlap,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInHarpia,
  mcpServerNote,
  sortAgentMcpServers,
  type BuiltinMcpOverlap,
  type McpServerGroup,
  type McpServerNote,
  type McpServerNoteTone,
} from "./toolsSettings.logic";

const TOOLS_GRID_ACTIONS =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content_max-content]";
const TOOLS_GRID_READONLY =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content]";
const AGENT_GRID =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_minmax(9rem,11.5rem)_max-content]";
const SUBGRID_ROW =
  "@min-[42rem]/tools-table:col-span-full @min-[42rem]/tools-table:grid-cols-subgrid @min-[42rem]/tools-table:gap-x-4";

/**
 * Settings → MCPs: the environment's own MCP servers, which every agent there gets, live status
 * probes, the sign-ins Harpia holds for them, and the servers agents load from their own configs,
 * ready to add.
 */
export function ToolsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-servers" title={gt`MCPs`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <ToolsSections key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

function ToolsSections({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const { scope, groups } = useSettingsScope();
  const navigate = useNavigate();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const probeCommand = useAtomCommand(serverEnvironment.mcpServerProbe, { reportFailure: false });
  const [probeResults, setProbeResults] = useState<
    Readonly<Record<string, { readonly result: McpServerProbeResult; readonly configKey: string }>>
  >({});
  const [probing, setProbing] = useState<Readonly<Record<string, boolean>>>({});
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";
  const failures =
    useAtomValue(mcpFailuresByEnvironmentAtom)
      .find((entry) => entry.environmentId === environmentId)
      ?.failures.filter(
        ({ projectId }) =>
          !projectScoped ||
          projectId === null ||
          scope.members.some(
            (member) => member.environmentId === environmentId && member.id === projectId,
          ),
      ) ?? [];
  const checkouts = new Map<ProjectId, { label: string; workspaceRoot: string }>();
  if (failures.length) {
    for (const group of groups) {
      const local = group.memberProjects.filter((member) => member.environmentId === environmentId);
      for (const { id, workspaceRoot } of local) {
        checkouts.set(id, {
          label: local.length > 1 ? workspaceRoot : group.displayName,
          workspaceRoot,
        });
      }
    }
  }
  const configs = settings?.mcpServers ?? {};
  const names = new Set(Object.keys(configs));
  const clearProbeResult = (name: string) => {
    setProbeResults((current) => {
      if (!(name in current)) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  };

  // A server just added at an address signs in as soon as its row shows it offers one.
  const [signInNext, setSignInNext] = useState<string | null>(null);
  const servers = useMcpServerDialog({
    environmentId,
    names,
    onAdded: (name, config) => {
      clearProbeResult(name);
      if (config.transport.type === "http") setSignInNext(name);
    },
    onEdited: (name) => {
      clearProbeResult(name);
    },
  });
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canReadOrchestration = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const emailStatusQuery = useEnvironmentQuery(
    canReadOrchestration ? emailEnvironment.status({ environmentId, input: {} }) : null,
  );
  const emailDialog = useEmailSettingsDialog({
    environmentId,
    status: emailStatusQuery.data,
  });
  const issuesEnabled = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.issues === true,
  );
  // Environment servers can only be edited under All projects.
  const canEdit = canManage && canWriteSettings && settings !== null && !projectScoped;
  const editDisabledReason = !canManage
    ? undefined
    : !canWriteSettings
      ? gt`This connection lacks permission to change settings on the selected environment.`
      : projectScoped
        ? gt`MCP servers apply to the whole environment. Select All projects to change them.`
        : undefined;
  const canEditProgressive = canWriteSettings && settings !== null && !projectScoped;
  const progressiveDisabledReason = !canWriteSettings
    ? gt`This connection lacks permission to change settings on the selected environment.`
    : projectScoped
      ? gt`Environment-wide setting. Select All projects to change it.`
      : undefined;
  const policy = useManagedPolicy(environmentId);
  // A locked server keeps its sign-in too: removing it would sign out, then fail to save.
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const serverNames = Object.keys(configs);
  const anyProbing = Object.values(probing).some(Boolean);

  const probeServer = async (name: string) => {
    const configKey = JSON.stringify(configs[name]) ?? "";
    setProbing((current) => ({ ...current, [name]: true }));
    const result = await probeCommand({ environmentId, input: { name } });
    setProbing((current) => ({ ...current, [name]: false }));
    if (result._tag === "Failure") {
      const error = formatEnvironmentQueryError(result.cause, m);
      setProbeResults((current) => ({
        ...current,
        [name]: {
          configKey,
          result: {
            name,
            status: "error",
            latencyMs: 0,
            tools: [],
            error,
            checkedAt: new Date().toISOString(),
          },
        },
      }));
      return;
    }
    setProbeResults((current) => ({
      ...current,
      [name]: { configKey, result: result.value },
    }));
  };

  const probeAll = async () => {
    if (serverNames.length === 0) return;
    await Promise.all(serverNames.map((name) => probeServer(name)));
  };

  return (
    <SettingsPageContainer>
      {canManage && settings && failures.length > 0 ? (
        <SettingsSection id="mcp-failures" title={gt`Needs attention`}>
          {failures.map(
            ({ name, instanceId, provider, signIn, canDisable, definedBy, projectId }) => {
              const checkout = projectId ? checkouts.get(projectId) : undefined;
              const projectTransport = projectId
                ? settings.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport
                : undefined;
              const config = definedBy === "settings" ? configOf(configs, name) : undefined;
              const source = config
                ? { transport: config.transport }
                : definedBy === "project" && projectId && projectTransport
                  ? {
                      projectId,
                      projectLabel: checkout?.workspaceRoot ?? projectId,
                      transport: projectTransport,
                    }
                  : definedBy === "agent" && canDisable && !isHarpiaMcpServer(settings, name)
                    ? ("agent" as const)
                    : null;
              const path =
                definedBy === "agent"
                  ? "disabledAgentMcpServers"
                  : definedBy === "project"
                    ? `projectSettingsOverrides.${projectId}.mcpServers.${name}`
                    : `mcpServers.${name}`;
              const locked = isManagedSettingPath(policy, path) ? managed : undefined;
              return (
                <SettingsRow
                  key={JSON.stringify([instanceId, name, definedBy, projectId])}
                  title={
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2">
                      <span className="flex min-w-0 items-center gap-2">
                        <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                        <span className="min-w-0 break-all">{name}</span>
                      </span>
                      {projectId ? (
                        <span className="min-w-0 break-all text-xs text-muted-foreground">
                          {checkout?.label ?? projectId}
                        </span>
                      ) : null}
                    </span>
                  }
                  description={
                    signIn ? (
                      <span className="flex flex-wrap gap-x-2">
                        {gt`${{ provider }} needs a sign-in`}
                        <InlineButton
                          onClick={() => {
                            const ref = scopeThreadRef(environmentId, signIn.threadId);
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: buildThreadRouteParams(
                                resolveThreadOpenRoute(ref, readThreadShell(ref), false),
                              ),
                            });
                          }}
                        >{gt`Open thread`}</InlineButton>
                      </span>
                    ) : (
                      gt`Failed to start in ${{ provider }}`
                    )
                  }
                  control={
                    <div className="flex items-center gap-3">
                      <McpSessionSignIn
                        environmentId={environmentId}
                        server={name}
                        target={signIn}
                      />
                      {source ? (
                        <EditControl
                          lockedReason={locked}
                          disabledReason={
                            definedBy === "project" && canWriteSettings
                              ? undefined
                              : editDisabledReason
                          }
                        >
                          <RemoveMcpServer
                            environmentId={environmentId}
                            name={name}
                            source={source}
                            disabled={
                              locked !== undefined ||
                              (definedBy === "project" ? !canWriteSettings : !canEdit)
                            }
                            onRemoved={() => clearProbeResult(name)}
                          />
                        </EditControl>
                      ) : null}
                    </div>
                  }
                />
              );
            },
          )}
        </SettingsSection>
      ) : null}
      <BuiltInHarpiaMcpSection
        environmentId={environmentId}
        progressiveDisclosure={settings === null ? null : settings.mcpProgressiveDisclosure}
        canEdit={canEditProgressive}
        canManageEmail={canManage}
        canQueryIssueTrackers={issuesEnabled && canReadOrchestration}
        emailStatus={emailStatusQuery.data}
        onConfigureEmail={emailDialog.open}
        lockedReason={
          isManagedSettingPath(policy, "mcpProgressiveDisclosure") ? managed : undefined
        }
        editDisabledReason={progressiveDisabledReason}
      />
      <SettingsSection
        id="mcp-servers"
        title={gt`MCP servers`}
        headerAction={
          canManage ? (
            <div className="flex items-center gap-2">
              {serverNames.length > 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={anyProbing}
                  aria-busy={anyProbing}
                  onClick={() => void probeAll()}
                >
                  {anyProbing ? <Spinner size="sm" /> : <ActivityIcon aria-hidden />}
                  <T>Check all</T>
                </Button>
              ) : null}
              <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
                <Button size="sm" variant="outline" disabled={!canEdit} onClick={servers.add}>
                  <PlusIcon aria-hidden />
                  <T>Add server</T>
                </Button>
              </EditControl>
            </div>
          ) : null
        }
      >
        <McpServerRows
          environmentId={environmentId}
          configs={configs}
          canManage={canManage}
          canEdit={canEdit}
          editDisabledReason={editDisabledReason}
          lockedReason={lockedReason}
          onEdit={servers.edit}
          signInNext={signInNext}
          onSignInNextHandled={() => setSignInNext(null)}
          probeResults={probeResults}
          probing={probing}
          onProbe={probeServer}
          onRemoved={clearProbeResult}
          onConfigureEmail={emailDialog.open}
        />
      </SettingsSection>
      {canManage ? (
        <AgentMcpServerRows
          environmentId={environmentId}
          configs={configs}
          serversOff={settings?.disabledAgentMcpServers ?? []}
          projectOverrides={settings?.projectSettingsOverrides ?? {}}
          canSwitch={canWriteSettings && settings !== null && !projectScoped}
          canAdd={canEdit}
          addLockedReason={addLockedReason}
          editDisabledReason={editDisabledReason}
          onImport={servers.importServer}
          onConfigureEmail={emailDialog.open}
        />
      ) : null}
      {servers.dialog}
      {emailDialog.dialog}
    </SettingsPageContainer>
  );
}

function McpServerRows({
  environmentId,
  configs,
  canManage,
  canEdit,
  editDisabledReason,
  lockedReason,
  onEdit,
  signInNext,
  onSignInNextHandled,
  probeResults,
  probing,
  onProbe,
  onRemoved,
  onConfigureEmail,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  /** Why an administrator's policy keeps this server as it is, if it does. */
  readonly lockedReason: (name: string) => string | undefined;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
  readonly signInNext: string | null;
  readonly onSignInNextHandled: () => void;
  readonly probeResults: Readonly<
    Record<string, { readonly result: McpServerProbeResult; readonly configKey: string }>
  >;
  readonly probing: Readonly<Record<string, boolean>>;
  readonly onProbe: (name: string) => Promise<void>;
  readonly onRemoved: (name: string) => void;
  readonly onConfigureEmail: () => void;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
    useMessages(),
  );
  const notice =
    editDisabledReason === undefined ? null : (
      <p className="px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl">
        {editDisabledReason}
      </p>
    );
  if (query.data === null) {
    return (
      <>
        {notice}
        {query.error === null ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                <Spinner size="sm" tone="muted" />
                <T>Checking your MCP servers…</T>
              </span>
            }
            role="status"
            aria-live="polite"
            aria-busy="true"
          />
        ) : (
          <SettingsRow
            title={<T>Couldn't check your MCP servers</T>}
            description={<span role="alert">{query.error}</span>}
            control={
              <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                <T>Try again</T>
              </Button>
            }
          />
        )}
      </>
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <>
        {notice}
        <SettingsRow
          title={<T>No MCP servers</T>}
          description={
            canManage ? (
              <T>Add one here, or from the servers your agents use below.</T>
            ) : (
              <T>No MCP servers configured on this environment.</T>
            )
          }
        />
      </>
    );
  }

  const offImpact = gatewayOffImpact(query.data.enabled, query.data.servers);
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  const gridCols = canManage ? TOOLS_GRID_ACTIONS : TOOLS_GRID_READONLY;
  const hasTopBanner = offImpact !== null || editDisabledReason !== undefined;

  return (
    <>
      {offImpact !== null ? (
        <McpGatewayOffRow environmentId={environmentId} impact={offImpact} />
      ) : null}
      {notice}
      <div className="@container/tools-table">
        <div className={gridCols}>
          <div
            aria-hidden
            className={cn(
              "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
              !hasTopBanner && "rounded-t-xl",
              SUBGRID_ROW,
            )}
          >
            <span>
              <T context="table column heading for MCP server name">Server</T>
            </span>
            <span>
              <T context="table column heading for MCP server URL or command">Address or command</T>
            </span>
            <span />
            {canManage ? <span /> : null}
          </div>
          {groups.flatMap(({ group, servers }, groupIndex) => [
            ...(showGroupHeaders
              ? [
                  <h3
                    key={`group:${group}`}
                    className={cn(
                      "px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground @min-[42rem]/tools-table:col-span-full",
                      groupIndex > 0 && "border-t border-border/50",
                    )}
                  >
                    <ServerGroupLabel group={group} />
                  </h3>,
                ]
              : []),
            ...servers.map((server, rowIndex) => {
              const probeEntry = probeResults[server.name];
              const currentConfigKey = JSON.stringify(configs[server.name]) ?? "";
              const probeResult =
                probeEntry !== undefined && probeEntry.configKey === currentConfigKey
                  ? probeEntry.result
                  : undefined;
              return (
                <McpGatewayServerRow
                  key={`server:${server.name}`}
                  environmentId={environmentId}
                  server={server}
                  config={configOf(configs, server.name)}
                  canManage={canManage}
                  canEdit={canEdit}
                  isRefreshing={query.isPending}
                  divided={rowIndex > 0 || (!showGroupHeaders && groupIndex > 0)}
                  topRoundedOnNarrow={
                    !hasTopBanner && !showGroupHeaders && groupIndex === 0 && rowIndex === 0
                  }
                  lockedReason={lockedReason(server.name)}
                  editDisabledReason={editDisabledReason}
                  onEdit={onEdit}
                  signInNext={signInNext === server.name}
                  onSignInNextHandled={onSignInNextHandled}
                  onRecheck={() => query.refresh()}
                  probeResult={probeResult}
                  isProbing={probing[server.name] === true}
                  onProbe={() => void onProbe(server.name)}
                  onRemoved={() => onRemoved(server.name)}
                  onConfigureEmail={onConfigureEmail}
                />
              );
            }),
          ])}
        </div>
      </div>
    </>
  );
}

function McpGatewayOffRow({
  environmentId,
  impact,
}: {
  readonly environmentId: EnvironmentId;
  readonly impact: "sign-in-and-use" | "sign-in" | "use";
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 first:rounded-t-xl">
      <p className="min-w-0 text-xs text-muted-foreground">
        {impact === "use" ? (
          <T>
            Command and direct HTTP MCP servers work right away. Turn on the MCP gateway in Labs so
            agents use your Harpia-managed OAuth sign-ins.
          </T>
        ) : (
          <T>
            Command and direct HTTP MCP servers work right away. Turn on the MCP gateway in Labs for
            Harpia-managed OAuth sign-in.
          </T>
        )}
      </p>
      <Button
        variant="outline"
        size="sm"
        render={
          <Link to="/settings/labs" search={{ machine: environmentId }} hash="mcp-gateway-beta" />
        }
      >
        <T>Open Labs</T>
      </Button>
    </div>
  );
}

function ServerGroupLabel({ group }: { readonly group: McpServerGroup }) {
  switch (group) {
    case "signed-in":
      return <T context="MCP server group heading">Signed in</T>;
    case "needs-sign-in":
      return <T context="MCP server group heading">Needs sign-in</T>;
    case "other":
      return <T context="MCP server group heading">Other servers</T>;
  }
}

function RemoveMcpServer({
  environmentId,
  name,
  source,
  disabled,
  compact,
  onRemoved,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly source:
    | "agent"
    | {
        readonly transport: McpServerConfig["transport"];
        readonly projectId?: ProjectId;
        readonly projectLabel?: string;
      };
  readonly disabled: boolean;
  readonly compact?: boolean;
  readonly onRemoved?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [removing, setRemoving] = useState<"confirm" | "busy" | null>(null);
  const removeServer = async () => {
    if (source === "agent") {
      return save({
        environmentId,
        input: { patch: { setAgentMcpServerOff: { name, off: true } } },
      });
    }
    if (source.transport.type === "http") {
      const result = await signOut({
        environmentId,
        input: { server: name, removingFrom: source.projectId ?? null },
      });
      if (result._tag === "Failure") return result;
    }
    const patch = source.projectId
      ? { removeProjectMcpServer: { projectId: source.projectId, name } }
      : { mcpServers: { [name]: null } };
    return save({ environmentId, input: { patch } });
  };
  const remove = async () => {
    setRemoving("busy");
    const result = await removeServer();
    setRemoving(null);
    if (result._tag !== "Failure") {
      onRemoved?.();
    }
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't remove ${{ server: name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Removed ${{ server: name }}` },
    );
  };

  return (
    <>
      <Button
        variant={compact ? "ghost" : "outline"}
        size={compact ? "icon-sm" : "sm"}
        disabled={disabled}
        aria-label={gt`Remove ${{ server: name }} from Harpia`}
        onClick={() => setRemoving("confirm")}
      >
        <Trash2Icon aria-hidden />
        {compact ? null : <T>Remove</T>}
      </Button>
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && removing !== "busy") setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Remove ${{ server: name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {source !== "agent" && source.projectLabel ? (
                <span className="block break-all">{source.projectLabel}</span>
              ) : null}
              {source === "agent" ? (
                <T>
                  Agents in Harpia will stop loading this server. The original config stays in
                  place. You can turn it back on under Found in your agents.
                </T>
              ) : source.transport.type === "http" ? (
                <T>Harpia signs out unless another configuration uses this sign-in.</T>
              ) : (
                <T>Agents stop getting it from Harpia.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={removing === "busy"}
              render={<Button variant="outline" disabled={removing === "busy"} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={removing === "busy"}
              onClick={() => void remove()}
            >
              {removing === "busy" && <Spinner size="sm" />}
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function McpGatewayServerRow({
  environmentId,
  server,
  config,
  canManage,
  canEdit,
  isRefreshing,
  divided,
  topRoundedOnNarrow,
  lockedReason,
  editDisabledReason,
  onEdit,
  signInNext,
  onSignInNextHandled,
  onRecheck,
  probeResult,
  isProbing,
  onProbe,
  onRemoved,
  onConfigureEmail,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  /** Changing the server also needs settings:write, and the environment selected. */
  readonly canEdit: boolean;
  readonly isRefreshing: boolean;
  readonly divided: boolean;
  readonly topRoundedOnNarrow: boolean;
  /** Its settings are locked: no Edit or Remove, since Remove signs out before saving. */
  readonly lockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
  /** It was just added: start its sign-in if it offers one. */
  readonly signInNext: boolean;
  readonly onSignInNextHandled: () => void;
  readonly onRecheck: () => void;
  readonly probeResult: McpServerProbeResult | undefined;
  readonly isProbing: boolean;
  readonly onProbe: () => void;
  readonly onRemoved: () => void;
  readonly onConfigureEmail: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [signingOut, setSigningOut] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const input = { server: server.name };
  const toggleEnabled = async (checked: boolean) => {
    if (config === undefined || toggling) return;
    setToggling(true);
    const result = await save({
      environmentId,
      input: { patch: { mcpServers: { [server.name]: { ...config, enabled: checked } } } },
    });
    setToggling(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't update ${{ server: server.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };
  const { begin, dialog } = useMcpSignInDialog({
    server: server.name,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : {
            ok: true,
            value: {
              authorizationUrl: result.value.authorizationUrl,
              loopbackListening: result.value.loopbackListening,
            },
          };
    },
    complete: async (callbackUrl, signal) => {
      const result = await complete(
        {
          environmentId,
          input: callbackUrl === undefined ? input : { ...input, callbackUrl },
        },
        signal === undefined ? undefined : { signal },
      );
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
  });
  const leave = async () => {
    setSigningOut(true);
    const result = await signOut({ environmentId, input });
    setSigningOut(false);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't sign out of ${{ server: server.name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Signed out of ${{ server: server.name }}` },
    );
  };
  const group = classifyMcpServerGroup(server);
  const offersSignIn = server.signIn === "signed-out" && server.unavailable === undefined;
  const offersOptionalSignIn =
    server.signIn === "optional-sign-in" && server.unavailable === undefined;
  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (!signInNext) return;
    onSignInNextHandled();
    if (offersSignIn && canManage) void begin();
  }, [signInNext, offersSignIn, canManage, begin, onSignInNextHandled]);

  const note = mcpServerNote(server, config);
  const turnedOff = server.unavailable === "turned-off";
  const overlap = detectBuiltinMcpOverlap(server.name, config?.transport, server.summary);

  const signInControl =
    server.signIn === "signed-in" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={signingOut}
        aria-busy={signingOut}
        aria-label={gt`Sign out of ${{ server: server.name }}`}
        onClick={() => void leave()}
      >
        {signingOut ? <T>Signing out…</T> : <T>Sign out</T>}
      </Button>
    ) : group === "needs-sign-in" ? (
      <Button
        variant={offersSignIn ? "default" : "outline"}
        size="sm"
        disabled={!offersSignIn}
        aria-label={gt`Sign in to ${{ server: server.name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
    ) : offersOptionalSignIn ? (
      <Button
        variant="outline"
        size="sm"
        aria-label={gt`Sign in to ${{ server: server.name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
    ) : note?.kind === "unreachable" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={isRefreshing}
        aria-busy={isRefreshing}
        aria-label={gt`Check ${{ server: server.name }} again`}
        onClick={onRecheck}
      >
        {isRefreshing ? <T>Checking…</T> : <T>Check again</T>}
      </Button>
    ) : null;

  const actions = !canManage ? null : (
    <div className="flex items-center justify-end gap-1.5">
      {config === undefined ? null : (
        <Button
          variant="outline"
          size="sm"
          disabled={isProbing}
          aria-busy={isProbing}
          aria-label={gt`Test ${{ server: server.name }}`}
          onClick={onProbe}
        >
          {isProbing ? <Spinner size="sm" /> : <T>Test</T>}
        </Button>
      )}
      {signInControl}
      {config === undefined ? (
        <span aria-hidden className="inline-block size-8 shrink-0 sm:size-7" />
      ) : (
        <EditControl lockedReason={lockedReason} disabledReason={editDisabledReason}>
          <div className="flex items-center gap-1.5">
            <Switch
              size="sm"
              checked={config.enabled}
              disabled={!canEdit || lockedReason !== undefined || toggling}
              aria-label={
                config.enabled
                  ? gt`Disable ${{ server: server.name }}`
                  : gt`Enable ${{ server: server.name }}`
              }
              onCheckedChange={(checked) => void toggleEnabled(checked)}
            />
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={!canEdit}
              aria-label={gt`Edit ${{ server: server.name }}`}
              onClick={() => onEdit(server.name, config)}
            >
              <PencilIcon aria-hidden />
            </Button>
            <RemoveMcpServer
              environmentId={environmentId}
              name={server.name}
              source={{ transport: config.transport }}
              disabled={!canEdit || lockedReason !== undefined}
              compact
              onRemoved={onRemoved}
            />
          </div>
        </EditControl>
      )}
    </div>
  );

  return (
    <>
      <div
        className={cn(
          "grid min-h-10.5 items-center gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
          canManage ? "grid-cols-[minmax(0,1fr)_auto] gap-x-3" : "grid-cols-1",
          SUBGRID_ROW,
          divided && "border-t border-border/50",
          topRoundedOnNarrow && "@max-[42rem]/tools-table:rounded-t-xl",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <McpServerTitle
            name={server.name}
            icon={server.icon}
            command={config?.transport.type === "stdio"}
            dimmed={turnedOff}
          />
          {lockedReason === undefined ? null : (
            <SharedTooltipTrigger
              render={
                <span
                  tabIndex={0}
                  role="img"
                  aria-label={lockedReason}
                  className="inline-flex shrink-0 cursor-default items-center rounded-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={lockedReason}
            >
              <BuildingIcon aria-hidden className="size-3.5" />
            </SharedTooltipTrigger>
          )}
          {note === null ? null : (
            <span className="inline-flex shrink-0 @min-[42rem]/tools-table:hidden">
              <McpServerNoteBadge note={note} />
            </span>
          )}
        </div>

        <div
          className={cn(
            "col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1",
            note === null && "@min-[42rem]/tools-table:col-span-2",
          )}
        >
          <ServerAddressText summary={server.summary} />
        </div>

        {note === null ? null : (
          <div className="hidden min-w-0 @min-[42rem]/tools-table:block">
            <McpServerNoteBadge note={note} />
          </div>
        )}

        {canManage ? (
          <div className="col-start-2 row-span-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
            {actions}
          </div>
        ) : null}
      </div>
      {overlap === null ? null : (
        <BuiltinOverlapBar
          environmentId={environmentId}
          overlap={overlap}
          canManageEmail={canManage}
          onConfigureEmail={onConfigureEmail}
        />
      )}
      {probeResult === undefined ? null : (
        <McpProbeResultBar
          result={probeResult}
          expanded={toolsExpanded}
          onToggleExpanded={() => setToolsExpanded((value) => !value)}
        />
      )}
      {dialog}
    </>
  );
}

function McpProbeResultBar({
  result,
  expanded,
  onToggleExpanded,
}: {
  readonly result: McpServerProbeResult;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
}) {
  const gt = useGT();
  const toolCount = result.tools.length;
  const badge = (() => {
    switch (result.status) {
      case "connected":
        return (
          <Badge variant="success" size="sm">
            {gt`${plural(
              { count: toolCount },
              {
                one: part`Connected · ${{ count: toolCount }} tool`,
                other: part`Connected · ${{ count: toolCount }} tools`,
              },
            )}`}
          </Badge>
        );
      case "auth_required":
        return (
          <Badge variant="warning" size="sm">
            <T>Needs sign-in</T>
          </Badge>
        );
      case "disabled":
        return (
          <Badge variant="secondary" size="sm">
            <T>Turned off</T>
          </Badge>
        );
      case "error":
        return (
          <Badge variant="error" size="sm">
            <T>Error</T>
          </Badge>
        );
    }
  })();

  return (
    <div className="col-span-full flex flex-col gap-2 bg-muted/15 px-4 pt-1 pb-2.5 text-xs last:rounded-b-xl">
      <div className="flex flex-wrap items-center gap-2">
        {badge}
        {result.latencyMs > 0 ? (
          <span className="font-mono text-2xs text-muted-foreground">
            <Var>{`${Math.round(result.latencyMs)} ms`}</Var>
          </span>
        ) : null}
        {toolCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
          >
            {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
            {expanded ? <T>Hide tools</T> : <T>Show tools</T>}
          </Button>
        ) : null}
        {result.error ? (
          <span role="alert" className="min-w-0 break-words text-destructive-foreground">
            {result.error}
          </span>
        ) : null}
      </div>
      {expanded && toolCount > 0 ? (
        <ul className="grid gap-1 rounded-md border border-border/50 bg-background/60 p-2">
          {result.tools.map((tool) => (
            <li
              key={tool.name}
              className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2"
            >
              <span className="shrink-0 font-mono text-xs font-medium text-foreground">
                {tool.name}
              </span>
              {tool.description ? (
                <span className="min-w-0 text-xs text-muted-foreground">{tool.description}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const NOTE_DOT_CLASSNAME: Readonly<Record<McpServerNoteTone, string>> = {
  ready: "bg-muted-foreground/45",
  muted: "bg-muted-foreground/30",
  warning: "bg-warning",
  error: "bg-destructive",
};

function McpServerNoteBadge({ note }: { readonly note: McpServerNote }) {
  const gt = useGT();
  const { label, detail } = mcpServerNoteCopy(note, gt);
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={detail}
    >
      <span
        aria-hidden
        className={cn("size-2 shrink-0 rounded-full", NOTE_DOT_CLASSNAME[note.tone])}
      />
      <span className="truncate">{label}</span>
    </SharedTooltipTrigger>
  );
}

function mcpServerNoteCopy(
  note: McpServerNote,
  gt: ReturnType<typeof useGT>,
): {
  readonly label: string;
  readonly detail: string;
} {
  switch (note.kind) {
    case "signed-in-turned-off":
      return {
        label: gt({ context: "MCP server status" })`Turned off`,
        detail: gt`Turned off in settings. Harpia still holds its sign-in.`,
      };
    case "signed-in-local":
      return {
        label: gt({ context: "MCP server runs locally as a command" })`Local`,
        detail: gt`Runs on this machine. Harpia still holds its sign-in.`,
      };
    case "signed-in-insecure":
      return {
        label: gt({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: gt`Plain HTTP to another machine; Harpia won't send it a sign-in. Harpia still holds its sign-in.`,
      };
    case "unreachable":
      return {
        label: gt({ context: "MCP server did not answer" })`Unreachable`,
        detail: gt`Couldn't reach it to check for a sign-in.`,
      };
    case "headers":
      return {
        label: gt({ context: "MCP server authenticates via custom HTTP headers" })`Uses headers`,
        detail: gt`Uses the headers set here. Every agent gets it.`,
      };
    case "optional-sign-in":
      return {
        label: gt({
          context: "MCP server works without sign-in, with optional OAuth",
        })`Optional sign-in`,
        detail: gt`Works without sign-in. Sign in for higher rate limits or private access.`,
      };
    case "no-sign-in":
      return {
        label: gt({ context: "MCP server needs no OAuth sign-in" })`No sign-in`,
        detail: gt`Needs no sign-in. Every agent gets it.`,
      };
    case "local":
      return {
        label: gt({ context: "MCP server runs locally as a command" })`Local`,
        detail: gt`Runs on this machine; agents start it themselves.`,
      };
    case "insecure":
      return {
        label: gt({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: gt`Plain HTTP to another machine; Harpia won't send it a sign-in.`,
      };
    case "turned-off":
      return {
        label: gt({ context: "MCP server status" })`Turned off`,
        detail: gt`Turned off in settings.`,
      };
  }
}

function ServerAddressText({ summary }: { readonly summary: string }) {
  return (
    <SharedTooltipTrigger
      render={<span className="block truncate font-mono text-xs leading-5 text-muted-foreground" />}
      label={summary}
      align="start"
      variant="code"
    >
      {summary}
    </SharedTooltipTrigger>
  );
}

/** Wraps an unavailable edit control so hover and keyboard focus still explain why it is off. */
function EditControl({
  lockedReason,
  disabledReason,
  children,
}: {
  readonly lockedReason: string | undefined;
  readonly disabledReason: string | undefined;
  readonly children: ReactNode;
}) {
  if (lockedReason !== undefined) {
    return <ManagedControl reason={lockedReason}>{children}</ManagedControl>;
  }
  if (disabledReason === undefined) return children;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-label={disabledReason}
          className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={disabledReason}
    >
      <span inert className="inline-flex">
        {children}
      </span>
    </SharedTooltipTrigger>
  );
}

function AgentMcpServerRows({
  environmentId,
  configs,
  serversOff,
  projectOverrides,
  canSwitch,
  canAdd,
  addLockedReason,
  editDisabledReason,
  onImport,
  onConfigureEmail,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  /** The agents' own servers Harpia's agent sessions skip, by name. */
  readonly serversOff: ReadonlyArray<string>;
  readonly projectOverrides: ServerSettings["projectSettingsOverrides"];
  readonly canSwitch: boolean;
  readonly canAdd: boolean;
  readonly addLockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onImport: (server: AgentMcpServer, name: string) => void;
  readonly onConfigureEmail: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
    m,
  );
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [importingAll, setImportingAll] = useState(false);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const isOff = (name: string) =>
    isAgentMcpServerOff(
      {
        disabledAgentMcpServers: serversOff,
        mcpServers: configs,
        projectSettingsOverrides: projectOverrides,
      },
      name,
    );
  const turnOnAgentServer = async (name: string) => {
    const result = perServerUpdates
      ? await updateSettings({
          environmentId,
          input: { patch: { setAgentMcpServerOff: { name, off: false } } },
        })
      : await writeAgentMcpServerOff(
          environmentId,
          serversOff,
          { server: name, off: false },
          (disabledAgentMcpServers) =>
            updateSettings({ environmentId, input: { patch: { disabledAgentMcpServers } } }),
        );
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't turn on ${{ server: name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };
  // The dimmed row and "Turn on" carry the off state; status text would widen the action column.
  const turnedOff = (name: string) => (
    <EditControl lockedReason={undefined} disabledReason={editDisabledReason}>
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Turn ${{ server: name }} back on for agents in Harpia`}
        disabled={!canSwitch}
        onClick={() => void turnOnAgentServer(name)}
      >
        <T context="lets agents load an MCP server again">Turn on</T>
      </Button>
    </EditControl>
  );
  const section = (children: ReactNode, filter?: ReactNode) => (
    <SettingsSection
      id="agent-mcp-servers"
      title={gt`Found in your agents`}
      description={
        <T>
          Servers from your agents' own configs. Adding one copies it to Harpia without changing
          their files.
        </T>
      }
      headerAction={filter}
    >
      {children}
    </SettingsSection>
  );
  if (query.data === null) {
    return section(
      query.error === null ? (
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              <T>Reading your agents' configs…</T>
            </span>
          }
          role="status"
          aria-live="polite"
          aria-busy="true"
        />
      ) : (
        <SettingsRow
          title={<T>Couldn't read your agents' configs</T>}
          description={<span role="alert">{query.error}</span>}
          control={
            <Button variant="outline" size="sm" onClick={() => query.refresh()}>
              <T>Try again</T>
            </Button>
          }
        />
      ),
    );
  }
  const names = new Set(Object.keys(configs));
  // The agents found, once each, in the order they first appear.
  const agents = [
    ...new Map(
      query.data.servers
        .flatMap((server) => server.sources)
        .map((source) => [source.driver, source]),
    ).values(),
  ];
  const shown = agents.some((source) => source.driver === agentFilter) ? agentFilter : "all";
  const servers = sortAgentMcpServers(
    query.data.servers.filter(
      (server) => shown === "all" || server.sources.some((source) => source.driver === shown),
    ),
    configs,
  );
  // A disabled server may come from a file Harpia doesn't read, such as a plugin's.
  const found = new Set(query.data.servers.map((server) => server.name));
  const unlisted =
    shown === "all" ? serversOff.filter((name) => isOff(name) && !found.has(name)) : [];
  if (servers.length === 0 && unlisted.length === 0) {
    return section(
      <SettingsRow
        title={<T>No MCP servers found</T>}
        description={
          <T>None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.</T>
        }
      />,
    );
  }
  const importableServers = servers.filter(
    (server) =>
      !isAgentMcpServerInHarpia(server, configs) &&
      server.transport !== undefined &&
      !isOff(server.name) &&
      server.valuesToEnter.length === 0,
  );

  const importAll = async () => {
    if (importableServers.length === 0 || importingAll) return;
    const usedNames = new Set(names);
    const patch: Record<string, McpServerConfig> = {};
    for (const server of importableServers) {
      if (server.transport === undefined) continue;
      const name = suggestMcpServerName(server.name, usedNames);
      usedNames.add(name);
      patch[name] = { enabled: true, transport: server.transport };
    }
    const count = Object.keys(patch).length;
    if (count === 0) return;
    setImportingAll(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { mcpServers: patch } },
    });
    setImportingAll(false);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't import MCP servers`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : {
            type: "success",
            title: gt`${plural(
              { count },
              {
                one: part`Imported ${{ count }} MCP server`,
                other: part`Imported ${{ count }} MCP servers`,
              },
            )}`,
          },
    );
  };

  const filter =
    agents.length < 2 ? undefined : (
      <Select
        value={shown}
        onValueChange={(value) => {
          if (value !== null) setAgentFilter(value);
        }}
      >
        <SelectTrigger aria-label={gt`Show servers from`} className="min-w-40" size="sm">
          <SelectValue>
            {shown === "all" ? (
              <T>All agents</T>
            ) : (
              <AgentOption source={agents.find((source) => source.driver === shown)} />
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="all">
            <T>All agents</T>
          </SelectItem>
          {agents.map((source) => (
            <SelectItem key={source.driver} value={source.driver}>
              <AgentOption source={source} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );

  const headerAction =
    importableServers.length === 0 && filter === undefined ? undefined : (
      <div className="flex flex-wrap items-center gap-2">
        {importableServers.length > 0 ? (
          <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
            <Button
              size="sm"
              variant="outline"
              disabled={!canAdd || importingAll}
              aria-busy={importingAll}
              onClick={() => void importAll()}
            >
              {importingAll ? <Spinner size="sm" /> : <DownloadIcon aria-hidden />}
              <T>Import all</T>
            </Button>
          </EditControl>
        ) : null}
        {filter}
      </div>
    );

  return section(
    <div className="@container/tools-table">
      <div className={AGENT_GRID}>
        <div
          aria-hidden
          className={cn(
            "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 first:rounded-t-xl @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
            SUBGRID_ROW,
          )}
        >
          <span>
            <T context="table column heading for MCP server name">Server</T>
          </span>
          <span>
            <T context="table column heading for MCP server URL or command">Address or command</T>
          </span>
          <span>
            <T context="table column heading for which agents configure an MCP server">From</T>
          </span>
          <span />
        </div>
        {servers.map((server, index) => {
          const added = isAgentMcpServerInHarpia(server, configs);
          const unsupported = server.transport === undefined;
          const off = isOff(server.name);
          const quiet = added || unsupported || off;
          const compactSources = formatAgentSourcesCompact(server.sources);
          const detailSources = formatAgentSourcesDetail(server.sources);
          const summary =
            server.transport === undefined
              ? undefined
              : mcpServerTransportSummary(server.transport);
          const overlap = detectBuiltinMcpOverlap(server.name, server.transport, summary);
          return (
            <Fragment
              key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
            >
              <div
                className={cn(
                  "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
                  SUBGRID_ROW,
                  index > 0 ? "border-t border-border/50" : "@max-[42rem]/tools-table:rounded-t-xl",
                )}
              >
                <div className="min-w-0">
                  <McpServerTitle
                    name={server.name}
                    icon={server.icon}
                    command={server.transport?.type === "stdio"}
                    dimmed={quiet}
                  />
                </div>

                <div className="col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1">
                  {summary !== undefined ? (
                    <ServerAddressText summary={summary} />
                  ) : server.unsupported === "sse" ? (
                    <span className="block truncate text-xs leading-5 text-muted-foreground">
                      <T>SSE transport</T>
                    </span>
                  ) : null}
                </div>

                <div className="col-start-1 row-start-3 min-w-0 @min-[42rem]/tools-table:col-start-3 @min-[42rem]/tools-table:row-start-1">
                  <SharedTooltipTrigger
                    render={
                      <span
                        tabIndex={0}
                        className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    }
                    label={detailSources}
                    className="whitespace-pre-line"
                  >
                    <AgentIcons sources={server.sources} dimmed={quiet} />
                    <span className="truncate">{compactSources}</span>
                  </SharedTooltipTrigger>
                </div>

                <div className="col-start-2 row-span-3 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
                  {off ? (
                    turnedOff(server.name)
                  ) : added ? (
                    <SharedTooltipTrigger
                      render={
                        <span className="inline-flex cursor-default items-center gap-1 text-xs leading-5 text-muted-foreground" />
                      }
                      label={gt`Already in Harpia.`}
                    >
                      <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                      <T context="agent MCP server already added to Harpia">Added</T>
                    </SharedTooltipTrigger>
                  ) : unsupported ? (
                    <SharedTooltipTrigger
                      render={
                        <span
                          tabIndex={0}
                          className="inline-flex cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        />
                      }
                      label={gt`Uses SSE, which Harpia doesn't support.`}
                    >
                      <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                      <T context="agent MCP server uses unsupported transport">Unsupported</T>
                    </SharedTooltipTrigger>
                  ) : (
                    <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={gt`Add ${{ server: server.name }} to Harpia`}
                        disabled={!canAdd}
                        onClick={() => onImport(server, suggestMcpServerName(server.name, names))}
                      >
                        <T context="verb, adds an agent's MCP server to Harpia">Add</T>
                      </Button>
                    </EditControl>
                  )}
                </div>
              </div>
              {overlap === null ? null : (
                <BuiltinOverlapBar
                  environmentId={environmentId}
                  overlap={overlap}
                  canManageEmail={true}
                  onConfigureEmail={onConfigureEmail}
                />
              )}
            </Fragment>
          );
        })}
        {unlisted.map((name, index) => (
          <div
            key={`off:${name}`}
            className={cn(
              "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 last:rounded-b-xl @min-[42rem]/tools-table:py-1.5",
              SUBGRID_ROW,
              servers.length + index > 0
                ? "border-t border-border/50"
                : "@max-[42rem]/tools-table:rounded-t-xl",
            )}
          >
            <div className="min-w-0">
              <McpServerTitle name={name} icon={undefined} command={false} dimmed />
            </div>
            <div className="col-start-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4">
              {turnedOff(name)}
            </div>
          </div>
        ))}
      </div>
    </div>,
    headerAction,
  );
}

/** A server's name with its icon: the one it advertises or its site's, else what kind it is. */
function McpServerTitle({
  name,
  icon,
  command,
  dimmed = false,
}: {
  readonly name: string;
  readonly icon: string | undefined;
  readonly command: boolean;
  readonly dimmed?: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <McpServerIcon
        icon={icon}
        command={command}
        className={cn("size-4", dimmed && "opacity-55")}
      />
      <SharedTooltipTrigger
        render={
          <span
            className={cn(
              "min-w-0 truncate text-sm leading-5 font-medium",
              dimmed ? "text-muted-foreground" : "text-foreground",
            )}
          />
        }
        label={name}
        align="start"
      >
        {name}
      </SharedTooltipTrigger>
    </span>
  );
}

/** The agents whose configs name a server, once each; their names follow in the text. */
function AgentIcons({
  sources,
  dimmed = false,
}: {
  readonly sources: ReadonlyArray<AgentMcpServerSource>;
  readonly dimmed?: boolean;
}) {
  const agents = [...new Map(sources.map((source) => [source.driver, source])).values()];
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center gap-1", dimmed && "opacity-60")}
    >
      {agents.map((source) => (
        <ProviderInstanceIcon
          key={source.driver}
          driverKind={source.driver}
          displayName={source.agent}
          badgeContent="none"
          iconClassName="size-3.5"
        />
      ))}
    </span>
  );
}

/** An agent with its logo, as the filter lists it. */
function AgentOption({ source }: { readonly source: AgentMcpServerSource | undefined }) {
  if (source === undefined) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <ProviderInstanceIcon
        driverKind={source.driver}
        displayName={source.agent}
        badgeContent="none"
        iconClassName="size-3.5"
      />
      {source.agent}
    </span>
  );
}

function BuiltInHarpiaMcpSection({
  environmentId,
  progressiveDisclosure,
  canEdit,
  canManageEmail,
  canQueryIssueTrackers,
  emailStatus,
  onConfigureEmail,
  lockedReason,
  editDisabledReason,
}: {
  readonly environmentId: EnvironmentId;
  readonly progressiveDisclosure: boolean | null;
  readonly canEdit: boolean;
  readonly canManageEmail: boolean;
  readonly canQueryIssueTrackers: boolean;
  readonly emailStatus: EmailStatusSnapshot | null | undefined;
  readonly onConfigureEmail: () => void;
  readonly lockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pendingChecked, setPendingChecked] = useState<boolean | null>(null);
  const trackerQuery = useEnvironmentQuery(
    canQueryIssueTrackers
      ? issueTrackerEnvironment.connections({ environmentId, input: {} })
      : null,
  );
  const linearEntries = [
    ...(trackerQuery.data?.trackers ?? []),
    ...(trackerQuery.data?.accounts ?? []),
  ].filter((entry) => entry.tracker === "linear");
  const linearUsable = linearEntries.some((entry) => entry.connected && entry.account !== null);
  const linearRejected =
    !linearUsable && linearEntries.some((entry) => entry.connected && entry.account === null);
  const displayedChecked = pendingChecked ?? progressiveDisclosure ?? true;

  const toggleProgressiveDisclosure = async (checked: boolean) => {
    if (pendingChecked !== null) return;
    setPendingChecked(checked);
    const result = await save({
      environmentId,
      input: { patch: { mcpProgressiveDisclosure: checked } },
    });
    setPendingChecked(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't update Harpia MCP Just-in-Time`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  return (
    <SettingsSection
      id="harpia-builtin-mcp"
      title={gt`Built-in Harpia MCP`}
      description={<T>Built-in integrations that load only when an agent uses them.</T>}
    >
      <SettingsRow
        title={
          <HarpiaFeatureLockup
            feature="MCP Just-in-Time"
            badge={
              progressiveDisclosure !== null ? (
                <Badge variant={displayedChecked ? "success" : "secondary"} size="sm">
                  {displayedChecked ? <T>Active</T> : <T>Off</T>}
                </Badge>
              ) : null
            }
            info={
              <HarpiaFeatureInfo
                feature="MCP Just-in-Time"
                tooltip={gt`How Harpia MCP Just-in-Time works`}
                ariaLabel={gt`Learn how Harpia MCP Just-in-Time works`}
                tagline={<T>Loads each tool only when your agent needs it.</T>}
                comparison={{
                  before: {
                    label: <T>Standard MCP</T>,
                    metric: <T>~15k to 40k tokens</T>,
                    barWidthClass: "w-11/12",
                    tone: "warning",
                    description: <T>Loads every tool schema on turn one.</T>,
                  },
                  after: {
                    label: <HarpiaFeatureLockup feature="Just-in-Time" size="sm" />,
                    metric: <T>~1.5k tokens</T>,
                    barWidthClass: "w-1/12",
                    tone: "success",
                    description: <T>Loads only the schemas your agent asks for.</T>,
                  },
                }}
                steps={{
                  heading: <T>How it works</T>,
                  items: [
                    {
                      id: "catalog",
                      description: (
                        <T>Harpia indexes your built-in and external MCP servers together.</T>
                      ),
                    },
                    {
                      id: "discovery",
                      description: (
                        <T>When an agent needs a tool, it searches and pulls just that schema.</T>
                      ),
                    },
                    {
                      id: "execution",
                      description: (
                        <T>
                          Calls run per thread with pooled stdio servers and automatic OAuth
                          refresh.
                        </T>
                      ),
                    },
                  ],
                }}
                sections={[
                  {
                    id: "agents",
                    heading: <T>Agent support</T>,
                    items: [
                      {
                        id: "hub",
                        title: <HarpiaFeatureLockup feature="Just-in-Time Hub" size="sm" />,
                        badge: (
                          <Badge variant="success" size="sm">
                            <T>Built-in + External</T>
                          </Badge>
                        ),
                        description: (
                          <T>Antigravity, Cursor, OpenCode, Kiro, Muse, fx, and ACP agents.</T>
                        ),
                      },
                      {
                        id: "native",
                        title: <T>Native on-demand</T>,
                        badge: (
                          <Badge variant="secondary" size="sm">
                            <T>Native MCP</T>
                          </Badge>
                        ),
                        description: (
                          <T>
                            Claude Code, Codex, and Pi already load tools on demand natively,
                            keeping per-tool approvals.
                          </T>
                        ),
                      },
                    ],
                  },
                ]}
              />
            }
          />
        }
        description={
          <T>
            Loads MCP tools only when an agent asks for them, keeping up to 90% more context free.
          </T>
        }
        control={
          <EditControl lockedReason={lockedReason} disabledReason={editDisabledReason}>
            <Switch
              checked={displayedChecked}
              disabled={!canEdit || lockedReason !== undefined || pendingChecked !== null}
              aria-label={gt`Harpia MCP Just-in-Time`}
              onCheckedChange={(checked) => void toggleProgressiveDisclosure(checked)}
            />
          </EditControl>
        }
      />
      <div className="px-3 pt-3 pb-1.5 text-xs font-medium text-muted-foreground sm:px-4 [&+[data-slot=settings-row]]:border-t-0">
        <T>Included native integrations</T>
      </div>
      <SettingsRow
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            <LinearIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span>
              <T>Linear</T>
            </span>
            {trackerQuery.data !== null ? (
              linearUsable ? (
                <Badge variant="success" size="sm">
                  <T>Connected</T>
                </Badge>
              ) : linearRejected ? (
                <Badge variant="error" size="sm">
                  <T>Credential rejected</T>
                </Badge>
              ) : (
                <Badge variant="secondary" size="sm">
                  <T>Not connected</T>
                </Badge>
              )
            ) : null}
          </span>
        }
        description={
          <T>
            28 native tools for issues, comments, projects, cycles, and thread links. No external
            Linear MCP required.
          </T>
        }
        control={
          <Button
            variant="outline"
            size="sm"
            render={
              <Link
                to="/settings/source-control"
                search={{ machine: environmentId }}
                hash="issue-trackers"
              />
            }
          >
            <T>Configure</T>
          </Button>
        }
      />
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-2">
            <GitBranchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span>
              <T>GitHub, GitLab & Azure DevOps</T>
            </span>
          </span>
        }
        description={<T>Native pull request, CI log, review, and issue tools loaded on demand.</T>}
        control={
          <Button
            variant="outline"
            size="sm"
            render={<Link to="/settings/source-control" search={{ machine: environmentId }} />}
          >
            <T>Configure</T>
          </Button>
        }
      />
      <SettingsRow
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            <MailIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span>
              <T>Email (Gmail, IMAP & SMTP)</T>
            </span>
            <EmailFeatureInfo />
            {emailStatus !== null && emailStatus !== undefined ? (
              emailStatus.connected ? (
                <>
                  <Badge variant="success" size="sm">
                    {emailStatus.connectedCount > 1 ? (
                      <T>
                        Connected (<Var>{emailStatus.connectedCount}</Var>)
                      </T>
                    ) : (
                      <T>Connected</T>
                    )}
                  </Badge>
                  <Badge variant="secondary" size="sm">
                    {emailStatus.sendMode === "allow_send" ? (
                      <T>Send enabled</T>
                    ) : (
                      <T>Drafts only</T>
                    )}
                  </Badge>
                </>
              ) : emailStatus.status === "auth_failed" ? (
                <Badge variant="error" size="sm">
                  <T>Credential rejected</T>
                </Badge>
              ) : (
                <Badge variant="secondary" size="sm">
                  <T>Not connected</T>
                </Badge>
              )
            ) : null}
          </span>
        }
        description={
          <T>
            6 native tools to search, read, draft, and send emails via Gmail, iCloud, Fastmail,
            Outlook, Yahoo, or custom IMAP/SMTP.
          </T>
        }
        control={
          <Button variant="outline" size="sm" disabled={!canManageEmail} onClick={onConfigureEmail}>
            <T>Configure</T>
          </Button>
        }
      />
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-2">
            <UsersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span>
              <T>Harpia Collab</T>
            </span>
          </span>
        }
        description={<T>Publish UI Studio and database diagram revisions for team review.</T>}
        control={
          <Button
            variant="outline"
            size="sm"
            render={<Link to="/settings/collab" search={{ machine: environmentId }} />}
          >
            <T>Configure</T>
          </Button>
        }
      />
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-2">
            <LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span>
              <T>Browser, Devices & Studio</T>
            </span>
          </span>
        }
        description={
          <T>Built-in browser automation, iOS/Android simulators, HTML previews, and diagrams.</T>
        }
        control={
          <Badge variant="secondary" size="sm">
            <T>Built-in</T>
          </Badge>
        }
      />
    </SettingsSection>
  );
}

function BuiltinOverlapBar({
  environmentId,
  overlap,
  canManageEmail,
  onConfigureEmail,
}: {
  readonly environmentId: EnvironmentId;
  readonly overlap: BuiltinMcpOverlap;
  readonly canManageEmail: boolean;
  readonly onConfigureEmail: () => void;
}) {
  return (
    <div className="col-span-full flex flex-wrap items-center justify-between gap-2 bg-muted/15 px-4 py-1.5 text-xs last:rounded-b-xl">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge variant="info" size="sm">
          <T>Built-in available</T>
        </Badge>
        <span className="min-w-0 text-muted-foreground">
          {overlap.id === "linear" ? (
            <T>Harpia includes native Linear tools on demand. No external MCP needed.</T>
          ) : overlap.id === "email" ? (
            <T>Harpia includes native Email tools on demand. No external Gmail MCP needed.</T>
          ) : (
            <T>Harpia includes native GitHub pull request and CI tools on demand.</T>
          )}
        </span>
      </div>
      {overlap.id === "email" ? (
        <Button variant="outline" size="xs" disabled={!canManageEmail} onClick={onConfigureEmail}>
          <T>Configure built-in</T>
        </Button>
      ) : (
        <Button
          variant="outline"
          size="xs"
          render={
            <Link
              to={overlap.to}
              search={{ machine: environmentId }}
              {...(overlap.hash === undefined ? {} : { hash: overlap.hash })}
            />
          }
        >
          <T>Configure built-in</T>
        </Button>
      )}
    </div>
  );
}
