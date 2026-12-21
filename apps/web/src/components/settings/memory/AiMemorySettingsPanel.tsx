import { useAtomValue } from "@effect/atom-react";
import type {
  AiMemoryLinkSource,
  AiMemoryProviderKind,
  EnvironmentId,
  ProjectId,
} from "@harpia/contracts";
import { T, useGT } from "gt-react";
import { BrainIcon, PlugZapIcon, RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";

import { aiMemoryEnvironment } from "../../../state/aiMemory";
import { useProjects } from "../../../state/entities";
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

function ProjectMemoryLinkRow({
  environmentId,
  projectId,
  projectTitle,
  workspaceRoot,
  canEdit,
  onEditLink,
  onResetLink,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly workspaceRoot: string;
  readonly canEdit: boolean;
  readonly onEditLink: (args: {
    readonly projectId: ProjectId;
    readonly projectTitle: string;
    readonly workspace: string;
    readonly project: string;
  }) => void;
  readonly onResetLink: (projectId: ProjectId) => void;
}) {
  const gt = useGT();
  const linkQuery = useEnvironmentQuery(
    aiMemoryEnvironment.projectLink({
      environmentId,
      input: { projectId, workspaceRoot },
    }),
  );

  const link = linkQuery.data;

  const sourceLabel = (source: AiMemoryLinkSource): string => {
    switch (source) {
      case "toml":
        return gt`.ai-memory.toml`;
      case "git_remote":
        return gt`Git remote`;
      case "folder":
        return gt`Folder`;
      case "manual":
        return gt`Manual`;
    }
  };

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span>{projectTitle}</span>
          {link ? (
            <>
              <Badge variant="outline">
                {link.workspace}/{link.project}
              </Badge>
              <Badge variant={link.source === "manual" ? "warning" : "secondary"}>
                {sourceLabel(link.source)}
              </Badge>
              {link.repoLinks.length > 0 ? (
                <Badge variant="secondary">
                  {link.repoLinks.length} {gt`repos`}
                </Badge>
              ) : null}
            </>
          ) : null}
        </span>
      }
      description={workspaceRoot}
      control={
        <div className="flex flex-wrap items-center gap-2">
          {link?.source === "manual" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!canEdit}
              onClick={() => onResetLink(projectId)}
            >
              <RotateCcwIcon className="size-3.5" />
              <T>Auto-link</T>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            disabled={!canEdit || !link}
            onClick={() => {
              if (!link) return;
              onEditLink({
                projectId,
                projectTitle,
                workspace: link.workspace,
                project: link.project,
              });
            }}
          >
            <T>Override</T>
          </Button>
        </div>
      }
    />
  );
}

export function AiMemorySettingsPanel({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);

  const canEdit = useAtomValue(aiMemoryEnvironment.updateConfig.permissionAtom(environmentId));
  const snapshotQuery = useEnvironmentQuery(
    aiMemoryEnvironment.snapshot({ environmentId, input: {} }),
  );
  const updateConfig = useAtomCommand(aiMemoryEnvironment.updateConfig, { reportFailure: false });
  const testConnection = useAtomCommand(aiMemoryEnvironment.testConnection, {
    reportFailure: false,
  });
  const setProjectLink = useAtomCommand(aiMemoryEnvironment.setProjectLink, {
    reportFailure: false,
  });

  const [cliBinaryDraft, setCliBinaryDraft] = useState<string | null>(null);
  const [endpointDraft, setEndpointDraft] = useState<string | null>(null);
  const [tokenSecretRefDraft, setTokenSecretRefDraft] = useState<string | null>(null);
  const [inlineTokenDraft, setInlineTokenDraft] = useState("");
  const [defaultWorkspaceDraft, setDefaultWorkspaceDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [overrideDialog, setOverrideDialog] = useState<{
    readonly projectId: ProjectId;
    readonly projectTitle: string;
    readonly workspace: string;
    readonly project: string;
  } | null>(null);

  const snapshot = snapshotQuery.data;
  const config = snapshot?.config;
  const lastStatus = snapshot?.lastStatus ?? null;

  const providerLabel = (provider: AiMemoryProviderKind): string => {
    switch (provider) {
      case "disabled":
        return gt`Disabled`;
      case "akita_cli":
        return gt`Akita (Local CLI)`;
      case "akita_http":
        return gt`Akita (Remote HTTP)`;
    }
  };

  const handleQuickSetupAkita = () => {
    setSaving(true);
    void updateConfig({
      environmentId,
      input: {
        provider: "akita_cli",
        cliBinary: "ai-memory",
        autoLinkEnabled: true,
      },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Akita AI Memory enabled`,
        });
        handleTestConnection();
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to enable Akita AI Memory`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleChangeProvider = (provider: AiMemoryProviderKind) => {
    void updateConfig({
      environmentId,
      input: { provider },
    }).then((result) => {
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Failed to change AI Memory provider`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSaveSettings = () => {
    if (!config) return;
    setSaving(true);
    void updateConfig({
      environmentId,
      input: {
        ...(cliBinaryDraft !== null ? { cliBinary: cliBinaryDraft } : {}),
        ...(endpointDraft !== null ? { httpEndpoint: endpointDraft.trim() || null } : {}),
        ...(tokenSecretRefDraft !== null
          ? { tokenSecretRef: tokenSecretRefDraft.trim() || null }
          : {}),
        ...(inlineTokenDraft.trim().length > 0 ? { token: inlineTokenDraft.trim() } : {}),
        ...(defaultWorkspaceDraft !== null ? { defaultWorkspace: defaultWorkspaceDraft } : {}),
      },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        setCliBinaryDraft(null);
        setEndpointDraft(null);
        setTokenSecretRefDraft(null);
        setInlineTokenDraft("");
        setDefaultWorkspaceDraft(null);
        toastManager.add({
          type: "success",
          title: gt`AI Memory settings saved`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save AI Memory settings`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleTestConnection = () => {
    setTesting(true);
    void testConnection({
      environmentId,
      input: {},
    }).then((result) => {
      setTesting(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: result.value.ok ? "success" : "error",
          title: result.value.ok ? gt`AI Memory connected` : gt`AI Memory connection failed`,
          description: result.value.message,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`AI Memory connection check failed`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSaveOverride = () => {
    if (!overrideDialog) return;
    void setProjectLink({
      environmentId,
      input: {
        projectId: overrideDialog.projectId,
        workspace: overrideDialog.workspace.trim(),
        project: overrideDialog.project.trim(),
      },
    }).then((result) => {
      if (result._tag === "Success") {
        setOverrideDialog(null);
        toastManager.add({
          type: "success",
          title: gt`Project memory link updated`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to update project link`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleResetLink = (projectId: ProjectId) => {
    void setProjectLink({
      environmentId,
      input: { projectId, workspace: null, project: null },
    }).then((result) => {
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Restored automatic project link`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to reset project link`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const hasDirtyFields =
    cliBinaryDraft !== null ||
    endpointDraft !== null ||
    tokenSecretRefDraft !== null ||
    inlineTokenDraft.trim().length > 0 ||
    defaultWorkspaceDraft !== null;

  return (
    <>
      <SettingsSection
        {...searchableSetting("ai-memory")}
        title={gt`AI Memory (Akita)`}
        description={gt`Connect persistent cross-session project memory via Akita CLI or remote HTTP endpoint, with multi-root auto-linking.`}
        headerAction={
          <div className="flex items-center gap-2">
            {config?.provider === "disabled" ? (
              <Button size="xs" disabled={!canEdit || saving} onClick={handleQuickSetupAkita}>
                <BrainIcon className="size-3.5" />
                <T>1-click Akita setup</T>
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || testing}
                onClick={handleTestConnection}
              >
                <PlugZapIcon className="size-3.5" />
                <T>Test connection</T>
              </Button>
            )}
            <Button
              size="xs"
              variant="outline"
              disabled={snapshotQuery.isPending}
              onClick={() => snapshotQuery.refresh()}
            >
              <RefreshCwIcon className="size-3.5" />
              <T>Refresh</T>
            </Button>
          </div>
        }
      >
        {snapshotQuery.error ? (
          <SettingsRow
            title={gt`Unable to load AI Memory settings`}
            description={snapshotQuery.error}
          />
        ) : null}

        {lastStatus ? (
          <SettingsRow
            title={gt`Connection status`}
            description={lastStatus.message}
            control={
              <Badge variant={lastStatus.ok ? "success" : "error"}>
                {lastStatus.ok
                  ? lastStatus.latencyMs !== null
                    ? gt`Connected (${lastStatus.latencyMs}ms)`
                    : gt`Connected`
                  : gt`Disconnected`}
              </Badge>
            }
          />
        ) : null}

        <SettingsRow
          title={gt`Memory provider`}
          description={gt`Choose local Akita CLI or a remote Akita HTTP endpoint for remote and headless environments.`}
          control={
            <Select
              value={config?.provider ?? "disabled"}
              disabled={!canEdit || !config}
              onValueChange={(value) => {
                if (value === "disabled" || value === "akita_cli" || value === "akita_http") {
                  handleChangeProvider(value);
                }
              }}
            >
              <SelectTrigger size="sm">
                <SelectValue>{providerLabel(config?.provider ?? "disabled")}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="disabled">{providerLabel("disabled")}</SelectItem>
                <SelectItem value="akita_cli">{providerLabel("akita_cli")}</SelectItem>
                <SelectItem value="akita_http">{providerLabel("akita_http")}</SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        {config?.provider === "akita_cli" ? (
          <SettingsRow
            title={gt`Akita CLI binary`}
            description={gt`Executable name or absolute path invoked as <binary> call <tool> <json>.`}
            control={
              <Input
                value={cliBinaryDraft ?? config.cliBinary}
                disabled={!canEdit}
                onChange={(event) => setCliBinaryDraft(event.target.value)}
                placeholder={gt`ai-memory`}
              />
            }
          />
        ) : null}

        {config?.provider === "akita_http" ? (
          <>
            <SettingsRow
              title={gt`HTTP endpoint`}
              description={gt`Base URL of your Akita HTTP bridge (http:// or https://).`}
              control={
                <Input
                  value={endpointDraft ?? config.httpEndpoint ?? ""}
                  disabled={!canEdit}
                  onChange={(event) => setEndpointDraft(event.target.value)}
                  placeholder={gt`https://memory.example.com`}
                />
              }
            />
            <SettingsRow
              title={gt`Vault secret reference (optional)`}
              description={gt`Reference a bearer token stored in Harpia Secrets Vault (for example vault://AKITA_TOKEN).`}
              control={
                <Input
                  value={tokenSecretRefDraft ?? config.tokenSecretRef ?? ""}
                  disabled={!canEdit}
                  onChange={(event) => setTokenSecretRefDraft(event.target.value)}
                  placeholder={gt`vault://AKITA_TOKEN`}
                />
              }
            />
            <SettingsRow
              title={gt`Inline bearer token`}
              description={
                config.hasToken
                  ? gt`A token is already stored securely on the server. Enter a new value to replace it.`
                  : gt`Stored encrypted in the server secret store if no Vault reference is used.`
              }
              control={
                <div className="flex items-center gap-2">
                  <Input
                    type="password"
                    value={inlineTokenDraft}
                    disabled={!canEdit}
                    onChange={(event) => setInlineTokenDraft(event.target.value)}
                    placeholder={config.hasToken ? gt`Stored on server` : gt`Paste token`}
                  />
                  {config.hasToken && !config.tokenSecretRef ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit || saving}
                      onClick={() => {
                        setSaving(true);
                        void updateConfig({
                          environmentId,
                          input: { token: null },
                        }).then((result) => {
                          setSaving(false);
                          if (result._tag === "Success") {
                            setInlineTokenDraft("");
                            toastManager.add({
                              type: "success",
                              title: gt`Stored token cleared`,
                            });
                          } else {
                            toastManager.add({
                              type: "error",
                              title: gt`Failed to clear token`,
                              description: formatEnvironmentQueryError(result.cause),
                            });
                          }
                        });
                      }}
                    >
                      <T>Clear</T>
                    </Button>
                  ) : null}
                </div>
              }
            />
          </>
        ) : null}

        <SettingsRow
          title={gt`Default workspace`}
          description={gt`Fallback Akita workspace name when .ai-memory.toml does not declare one.`}
          control={
            <div className="flex items-center gap-2">
              <Input
                value={defaultWorkspaceDraft ?? config?.defaultWorkspace ?? "default"}
                disabled={!canEdit || !config}
                onChange={(event) => setDefaultWorkspaceDraft(event.target.value)}
                placeholder={gt`default`}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || saving || !hasDirtyFields}
                onClick={handleSaveSettings}
              >
                <T>Save</T>
              </Button>
            </div>
          }
        />

        <SettingsRow
          title={gt`Auto-link projects`}
          description={gt`Automatically resolve each repository via .ai-memory.toml, upstream/origin Git remote, or folder name.`}
          control={
            <Switch
              checked={config?.autoLinkEnabled ?? true}
              disabled={!canEdit || !config}
              onCheckedChange={(checked) => {
                void updateConfig({
                  environmentId,
                  input: { autoLinkEnabled: checked },
                }).then((result) => {
                  if (result._tag !== "Success") {
                    toastManager.add({
                      type: "error",
                      title: gt`Failed to update auto-link setting`,
                      description: formatEnvironmentQueryError(result.cause),
                    });
                  }
                });
              }}
              aria-label={gt`Auto-link projects`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("ai-memory-links")}
        title={gt`Project memory links`}
        description={gt`Resolved Akita workspace/project scopes for every registered project, including multi-root repositories.`}
      >
        {projects.length > 0 ? (
          projects.map((project) => (
            <ProjectMemoryLinkRow
              key={project.id}
              environmentId={environmentId}
              projectId={project.id}
              projectTitle={project.title}
              workspaceRoot={project.workspaceRoot}
              canEdit={canEdit}
              onEditLink={setOverrideDialog}
              onResetLink={handleResetLink}
            />
          ))
        ) : (
          <SettingsRow
            title={gt`No projects registered`}
            description={gt`Add a project to inspect its resolved AI Memory link.`}
          />
        )}
      </SettingsSection>

      <Dialog
        open={overrideDialog !== null}
        onOpenChange={(open) => {
          if (!open) setOverrideDialog(null);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Override AI Memory link</T>
            </DialogTitle>
            <DialogDescription>{overrideDialog?.projectTitle ?? ""}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1 text-xs font-medium">
                <span>
                  <T>Workspace</T>
                </span>
                <Input
                  value={overrideDialog?.workspace ?? ""}
                  onChange={(event) => {
                    if (!overrideDialog) return;
                    setOverrideDialog({ ...overrideDialog, workspace: event.target.value });
                  }}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium">
                <span>
                  <T>Project slug</T>
                </span>
                <Input
                  value={overrideDialog?.project ?? ""}
                  onChange={(event) => {
                    if (!overrideDialog) return;
                    setOverrideDialog({ ...overrideDialog, project: event.target.value });
                  }}
                />
              </label>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOverrideDialog(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              disabled={
                !overrideDialog ||
                overrideDialog.workspace.trim().length === 0 ||
                overrideDialog.project.trim().length === 0
              }
              onClick={handleSaveOverride}
            >
              <T>Save link</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
