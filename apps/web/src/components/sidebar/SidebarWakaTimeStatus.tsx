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
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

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
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        tooltip={tooltipParts.join(" | ")}
        onClick={() => {
          void navigate({ to: "/settings/tools" });
        }}
      >
        <ClockIcon className="size-3.5 shrink-0" />
        <span className="truncate text-xs">{label}</span>
        {status.pendingQueueCount > 0 ? (
          <Badge variant="warning">{status.pendingQueueCount}</Badge>
        ) : null}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
});
