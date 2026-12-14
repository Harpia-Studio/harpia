import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ClockIcon } from "lucide-react";
import { memo } from "react";

import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { wakatimeEnvironment } from "../../state/wakatime";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export const SidebarWakaTimeStatus = memo(function SidebarWakaTimeStatus() {
  const gt = useGT();
  const navigate = useNavigate();
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);

  const connectedEnvironmentId =
    [...configs.keys()].find(
      (environmentId) => presentations.get(environmentId)?.connection.phase === "connected",
    ) ?? null;

  const snapshotQuery = useEnvironmentQuery(
    connectedEnvironmentId === null
      ? null
      : wakatimeEnvironment.snapshot({
          environmentId: connectedEnvironmentId,
          input: {},
        }),
  );

  const snapshot = snapshotQuery.data;
  if (!snapshot || !snapshot.config.enabled) {
    return null;
  }

  const { status } = snapshot;
  const label = status.todayText ?? gt`WakaTime`;
  const tooltipParts = [
    status.todayText ? gt`WakaTime today: ${status.todayText}` : gt`WakaTime tracking active`,
    ...(status.activeRelayProject ? [gt`Relay: ${status.activeRelayProject}`] : []),
    ...(status.pendingQueueCount > 0 ? [gt`Queued: ${status.pendingQueueCount}`] : []),
  ];

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={() => {
              void navigate({ to: "/settings/wakatime" });
            }}
            className="flex w-full items-center justify-between gap-2 rounded-md border border-border/70 bg-accent/40 px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
          />
        }
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium">{label}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {status.activeRelayProject ? (
            <Badge variant="outline">{status.activeRelayProject}</Badge>
          ) : null}
          {status.pendingQueueCount > 0 ? (
            <Badge variant="warning">{status.pendingQueueCount}</Badge>
          ) : null}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{tooltipParts.join(" | ")}</TooltipPopup>
    </Tooltip>
  );
});
