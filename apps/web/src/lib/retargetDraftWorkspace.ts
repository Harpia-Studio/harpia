import { threadRuntimeIsActive } from "@harpia/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  type ScopedProjectRef,
  type HarpiaProjectFile,
} from "@harpia/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@harpia/shared/projectSettings";

import type { DraftSessionState } from "../composerDraftStore";
import { readProject, readThreadShells } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { resolveNewDraftStartFromOrigin } from "./chatThreadActions";
import { peekHarpiaProjectFile, readHarpiaProjectFile } from "./harpiaProjectFileDefaults";

function readWorkspaceContext(projectRef: ScopedProjectRef) {
  const project = readProject(projectRef);
  const serverConfig = readEnvironment(projectRef.environmentId)?.serverConfig;
  return { project, serverConfig, settings: serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS };
}

async function newThreadWorkspace(projectRef: ScopedProjectRef, signal: AbortSignal) {
  let { project, serverConfig, settings } = readWorkspaceContext(projectRef);
  let projectFile: HarpiaProjectFile | null = null;
  const workspaceRoot = project?.workspaceRoot;
  const baseSettings = resolveProjectSettings(settings, projectRef.projectId, project).settings;
  if (
    workspaceRoot &&
    baseSettings.worktreeIsolation !== "required" &&
    (baseSettings.defaultThreadEnvMode === null || baseSettings.worktreeIsolation === null)
  ) {
    const cached = peekHarpiaProjectFile(projectRef.environmentId, workspaceRoot);
    if (cached === undefined) {
      // A paired project can appear before its connection summary reports connected.
      projectFile = await readHarpiaProjectFile(projectRef.environmentId, workspaceRoot, signal);
      ({ project, serverConfig, settings } = readWorkspaceContext(projectRef));
    } else {
      projectFile = cached;
    }
  }
  const projectSettings = resolveProjectSettings(
    settings,
    projectRef.projectId,
    project,
    projectFile,
  );
  const envMode = resolveNewThreadEnvMode({
    projectSettings,
    workspaceRoot: project?.workspaceRoot ?? null,
    newProjectsRoot: serverConfig?.newProjectsRoot,
    projectHasThreads:
      readThreadShells().some(
        (thread) =>
          thread.environmentId === projectRef.environmentId &&
          thread.projectId === projectRef.projectId,
      ) ||
      readUnloadedThreadCount(
        [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
        [],
      ) > 0,
    localCheckoutBusy: readThreadShells().some(
      (thread) =>
        thread.environmentId === projectRef.environmentId &&
        thread.projectId === projectRef.projectId &&
        thread.worktreePath === null &&
        threadRuntimeIsActive(thread.runtime),
    ),
  });
  return {
    envMode,
    startFromOrigin: resolveNewDraftStartFromOrigin({
      envMode,
      newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
    }),
  };
}

/**
 * The workspace for a draft moving to another project or machine: the default a new thread
 * there starts with, unless the user chose one, which carries over.
 */
export async function retargetDraftWorkspace(
  draft: Pick<DraftSessionState, "workspaceExplicit" | "worktreePath">,
  projectRef: ScopedProjectRef,
  signal: AbortSignal,
): Promise<{ envMode?: DraftSessionState["envMode"]; startFromOrigin?: boolean }> {
  return draft.workspaceExplicit || draft.worktreePath !== null
    ? {}
    : newThreadWorkspace(projectRef, signal);
}
