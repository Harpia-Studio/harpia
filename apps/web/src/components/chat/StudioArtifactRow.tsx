import type { ScopedThreadRef } from "@harpia/contracts";
import type { StudioArtifactReference } from "@harpia/shared/studioArtifact";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, DatabaseIcon, LayersIcon } from "lucide-react";
import { useEffect } from "react";

import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";

import { Badge } from "../ui/badge";

// Remember which manifest attachments already auto-opened so scroll/remount never re-opens a closed panel.
const autoOpenedManifestIds = new Set<string>();

/**
 * Compact, sleek artifact launcher card inside the chat timeline.
 * Clicking it (or receiving a new artifact) opens the full interactive workbench in the Right Sidebar.
 */
export function StudioArtifactFrame(props: {
  readonly threadRef: ScopedThreadRef | undefined;
  readonly artifact: StudioArtifactReference;
}) {
  const gt = useGT();
  const { artifact, threadRef } = props;
  const activeSurface = useRightPanelStore((state) =>
    threadRef ? selectActiveRightPanelSurface(state.byThreadKey, threadRef) : null,
  );
  const isViewing =
    activeSurface?.kind === "studio" &&
    activeSurface.artifact.manifestAttachmentId === artifact.manifestAttachmentId;

  const openInStudio = () => {
    if (!threadRef) return;
    useRightPanelStore.getState().openStudio(threadRef, artifact);
  };

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- auto-opens newly published studio artifacts in the Right Sidebar once per attachment
  useEffect(() => {
    if (!threadRef) return;
    if (autoOpenedManifestIds.has(artifact.manifestAttachmentId)) return;
    autoOpenedManifestIds.add(artifact.manifestAttachmentId);
    useRightPanelStore.getState().openStudio(threadRef, artifact);
  }, [threadRef, artifact]);

  const summary = artifact.summary;
  const metaParts: Array<string> = [
    artifact.domain === "db" ? gt`DB Schema` : gt`UI Studio`,
    ...(summary?.variantCount !== undefined && summary.variantCount > 1
      ? [gt`${summary.variantCount} variants`]
      : []),
    ...(summary?.tableCount !== undefined ? [gt`${summary.tableCount} tables`] : []),
    ...(summary?.riskHighCount !== undefined && summary.riskHighCount > 0
      ? [gt`${summary.riskHighCount} high risk`]
      : []),
    ...(artifact.domain === "ui" && summary?.lintErrors === 0 && summary?.lintWarnings === 0
      ? [gt`Clean`]
      : []),
  ];

  return (
    <button
      type="button"
      onClick={openInStudio}
      className="group flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-card/80 px-3.5 py-2.5 text-left transition-colors hover:border-foreground/20 hover:bg-accent/40"
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground">
          {artifact.domain === "db" ? (
            <DatabaseIcon className="size-4" />
          ) : (
            <LayersIcon className="size-4" />
          )}
        </div>
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-foreground">{artifact.title}</div>
          <div className="truncate text-2xs text-muted-foreground">{metaParts.join(" · ")}</div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {isViewing ? (
          <Badge variant="success">{gt`Open`}</Badge>
        ) : (
          <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground transition-colors group-hover:text-foreground">
            <T>Open in Studio</T>
            <ArrowUpRightIcon className="size-3.5" />
          </span>
        )}
      </div>
    </button>
  );
}
