import type { ScopedProjectRef } from "@harpia/contracts";
import { flushSync } from "react-dom";

import { resolveDefaultWorktreeBaseBranch } from "../components/BranchToolbar.logic";
import { type DraftId, type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject } from "../state/entities";

type DraftWorkspaceDefault = Pick<DraftSessionState, "envMode" | "startFromOrigin">;

interface PendingWorkspaceDefault {
  readonly projectRef: ScopedProjectRef;
  readonly workspace: DraftWorkspaceDefault;
  readonly openedManual: boolean;
  readonly settled: Promise<void>;
}

const pendingDefaults = new Map<DraftId, PendingWorkspaceDefault>();

function isInProject(
  draft: DraftSessionState | null,
  projectRef: ScopedProjectRef,
): draft is DraftSessionState {
  return (
    draft !== null &&
    draft.promotedTo == null &&
    draft.environmentId === projectRef.environmentId &&
    draft.projectId === projectRef.projectId
  );
}

function acceptsWorkspaceDefault(
  draft: DraftSessionState | null,
  pending: PendingWorkspaceDefault,
): draft is DraftSessionState {
  return (
    isInProject(draft, pending.projectRef) &&
    draft.envMode === pending.workspace.envMode &&
    !draft.workspaceExplicit &&
    draft.worktreePath === null &&
    (pending.openedManual || draft.environmentSelection !== "manual")
  );
}

type CheckoutOutcome = boolean | "moved";

const pendingCheckouts = new Map<DraftId, Promise<CheckoutOutcome>>();

/**
 * A waiting send can resume only after the current checkout has been applied. Moving the draft
 * to another project drops the checkout, even if the draft moves back before it finishes.
 */
export function trackPendingDraftCheckout(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  checkoutReady: Promise<boolean>,
) {
  const { promise: settled, resolve } = Promise.withResolvers<CheckoutOutcome>();
  const isCurrent = () => pendingCheckouts.get(draftId) === settled;
  const release = (outcome: CheckoutOutcome) => {
    unsubscribe();
    if (isCurrent()) pendingCheckouts.delete(draftId);
    resolve(outcome);
  };
  const unsubscribe = useComposerDraftStore.subscribe((state) => {
    if (!isInProject(state.getDraftSession(draftId), projectRef)) release("moved");
  });
  pendingCheckouts.set(draftId, settled);
  checkoutReady.then(release, () => release(false));
  return isCurrent;
}

/** "moved" means the send waited on a checkout the draft left by changing projects. */
export function readPendingWorkspaceDefault(
  draftId: DraftId,
): Promise<CheckoutOutcome | void> | null {
  const checkout = pendingCheckouts.get(draftId);
  if (checkout) return checkout;
  const pending = pendingDefaults.get(draftId);
  if (!pending) return null;
  const draft = useComposerDraftStore.getState().getDraftSession(draftId);
  return acceptsWorkspaceDefault(draft, pending) ? pending.settled : null;
}

/** A visible draft can use a provisional workspace while its project file loads. */
export function trackPendingWorkspaceDefault(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  workspace: DraftWorkspaceDefault,
  resolution: Promise<DraftWorkspaceDefault>,
) {
  const { getDraftSession, setDraftThreadContext } = useComposerDraftStore.getState();
  const settled = resolution
    .then(async (resolved) => {
      const draft = getDraftSession(draftId);
      if (pendingDefaults.get(draftId) !== pending || !acceptsWorkspaceDefault(draft, pending))
        return;
      if (
        resolved.envMode === workspace.envMode &&
        resolved.startFromOrigin === workspace.startFromOrigin &&
        !(resolved.envMode === "worktree" && draft.branch === null)
      )
        return;
      // Resolve the default base branch before settling so a fast Send in New worktree mode does
      // not beat BranchToolbarBranchSelector's ref listing and fail with missingWorktreeBaseBranch.
      let defaultBranch: string | null = null;
      if (resolved.envMode === "worktree" && draft.branch === null) {
        const cwd = readProject(projectRef)?.workspaceRoot;
        if (cwd) {
          const modules = await Promise.all([
            import("@harpia/client-runtime/state/runtime"),
            import("../state/vcs"),
          ]).catch(() => null);
          if (modules !== null) {
            const [{ executeAtomQuery }, { vcsEnvironment }] = modules;
            const result = await executeAtomQuery(
              appAtomRegistry,
              vcsEnvironment.listRefs({
                environmentId: projectRef.environmentId,
                input: { cwd, limit: 2 },
              }),
              { reportDefect: false, reportFailure: false, signal: AbortSignal.timeout(5_000) },
            ).catch(() => null);
            if (result !== null && result._tag === "Success") {
              defaultBranch = resolveDefaultWorktreeBaseBranch(result.value.refs);
            }
          }
        }
      }
      const latestDraft = getDraftSession(draftId);
      if (
        pendingDefaults.get(draftId) !== pending ||
        !acceptsWorkspaceDefault(latestDraft, pending)
      )
        return;
      // A send waiting on this promise must see the resolved workspace when it resumes.
      flushSync(() =>
        setDraftThreadContext(draftId, {
          envMode: resolved.envMode,
          ...(defaultBranch !== null && latestDraft.branch === null
            ? {
                branch: defaultBranch,
                environmentSelection: latestDraft.environmentSelection ?? "auto",
              }
            : resolved.envMode === "local" && workspace.envMode !== "local"
              ? { branch: null }
              : {}),
          ...(latestDraft.startFromOrigin === workspace.startFromOrigin
            ? { startFromOrigin: resolved.startFromOrigin }
            : {}),
        }),
      );
    })
    .finally(() => {
      if (pendingDefaults.get(draftId) === pending) pendingDefaults.delete(draftId);
    });
  const pending = {
    projectRef,
    workspace,
    openedManual: getDraftSession(draftId)?.environmentSelection === "manual",
    settled,
  };
  pendingDefaults.set(draftId, pending);
}
