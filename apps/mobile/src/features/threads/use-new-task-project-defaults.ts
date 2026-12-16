import { resolveFilesystemReadAccess } from "@harpia/client-runtime/state/filesystem";
import { isScratchProject } from "@harpia/client-runtime/state/projects";
import type { EnvironmentProject } from "@harpia/client-runtime/state/shell";
import type { ProjectReadFileResult } from "@harpia/contracts";
import { DEFAULT_SERVER_SETTINGS, HARPIA_PROJECT_FILE_NAME } from "@harpia/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@harpia/shared/projectSettings";
import { parseHarpiaProjectFile } from "@harpia/shared/harpiaProjectFile";

import { m } from "../../i18n/messages";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useProjectHasThreads, useProjectLocalCheckoutBusy } from "../../state/project-has-threads";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";

/**
 * A project's new-task defaults: server settings merged with its harpia.json. The
 * new-task flow and the home pending-drafts list both read the default
 * workspace mode here, so a draft that never picked one shows what it sends.
 * Every read is a shared per-environment or per-project atom.
 */
export function useNewTaskProjectDefaults(project: EnvironmentProject | null) {
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const isScratch =
    project !== null && isScratchProject(project, serverConfig?.scratchWorkspaceRoot);
  const hasWorkspace = project !== null && project.workspaceRoot !== "";
  const baseSettings = resolveProjectSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
  );
  const needsProjectFile =
    !isScratch &&
    hasWorkspace &&
    baseSettings.settings.worktreeIsolation !== "required" &&
    (baseSettings.settings.defaultThreadEnvMode === null ||
      baseSettings.settings.worktreeIsolation === null);
  const fileAccessSession = useEnvironmentQuery(
    needsProjectFile ? environmentSession.sessionStateAtom(project.environmentId) : null,
  );
  const fileEnvironment = useEnvironmentPresentation(project?.environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    m,
  );
  const fileAccessPending = needsProjectFile && fileAccess.isPending;
  const harpiaProjectFileQuery = useEnvironmentQuery(
    needsProjectFile && fileAccess.canReadFiles
      ? projectEnvironment.readFile({
          environmentId: project.environmentId,
          input: {
            cwd: project.workspaceRoot,
            relativePath: HARPIA_PROJECT_FILE_NAME,
            allowMissing: true,
          },
        })
      : null,
  );
  const harpiaProjectFileData = harpiaProjectFileQuery.data as ProjectReadFileResult | null;
  const harpiaProjectFile =
    harpiaProjectFileData === null ||
    harpiaProjectFileData.exists === false ||
    harpiaProjectFileData.truncated
      ? null
      : parseHarpiaProjectFile(harpiaProjectFileData.contents);
  const projectSettings = resolveProjectSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
    harpiaProjectFile,
  );
  const projectHasThreads = useProjectHasThreads(project);
  const localCheckoutBusy = useProjectLocalCheckoutBusy(project);
  const defaultWorkspaceMode = isScratch
    ? "local"
    : resolveNewThreadEnvMode({
        projectSettings,
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: serverConfig?.newProjectsRoot,
        projectHasThreads,
        localCheckoutBusy,
      });
  // While harpia.json loads, the environment default is provisional; harpia.json may replace it.
  const defaultWorkspaceModeSettled =
    !needsProjectFile || (!harpiaProjectFileQuery.isPending && !fileAccessPending);
  return {
    serverConfig,
    isScratch,
    projectSettings,
    defaultWorkspaceMode,
    defaultWorkspaceModeSettled,
  };
}
