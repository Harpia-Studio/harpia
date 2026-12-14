import type { EnvironmentId } from "@harpia/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ClockIcon, RefreshCwIcon } from "lucide-react";
import { memo, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { wakatimeEnvironment } from "../../state/wakatime";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

export const ThreadDetailsWakaTime = memo(function ThreadDetailsWakaTime({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [refreshing, setRefreshing] = useState(false);

  const snapshotQuery = useEnvironmentQuery(
    wakatimeEnvironment.snapshot({ environmentId, input: {} }),
  );
  const refreshToday = useAtomCommand(wakatimeEnvironment.refreshToday, {
    reportFailure: false,
  });

  const snapshot = snapshotQuery.data;
  if (!snapshot || !snapshot.config.enabled || !snapshot.config.showInDetailsPanel) {
    return null;
  }

  const { config, status } = snapshot;
  const todayLabel = status.todayText ?? gt`0m`;
  const activeRepos = status.activeProjects.length > 0 ? status.activeProjects.join(", ") : null;
  const suppressedRepos =
    status.suppressedProjects.length > 0 ? status.suppressedProjects.join(", ") : null;
  const tooltipParts = [
    gt`WakaTime today: ${todayLabel}`,
    ...(!config.hasOAuthToken && status.todayText === null
      ? [gt`Add OAuth token in Settings to show hours`]
      : []),
    ...(status.activePriorityRule ? [gt`Priority: ${status.activePriorityRule}`] : []),
    ...(activeRepos ? [gt`Tracking: ${activeRepos}`] : []),
    ...(suppressedRepos ? [gt`Paused: ${suppressedRepos}`] : []),
    ...(status.pendingQueueCount > 0 ? [gt`Queued: ${status.pendingQueueCount}`] : []),
  ];

  return (
    <div className="group relative flex items-center rounded-lg">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="row"
              onClick={() => {
                void navigate({ to: "/settings/wakatime" });
              }}
            />
          }
        >
          <ClockIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className="min-w-0 flex-1 truncate pe-6">{todayLabel}</span>
          {status.pendingQueueCount > 0 ? (
            <Badge variant="warning">{status.pendingQueueCount}</Badge>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup>{tooltipParts.join(" · ")}</TooltipPopup>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <button
              type="button"
              aria-label={gt`Refresh WakaTime hours`}
              disabled={refreshing}
              onClick={(event) => {
                event.stopPropagation();
                setRefreshing(true);
                void refreshToday({ environmentId, input: { force: true } }).then(() => {
                  setRefreshing(false);
                });
              }}
              className="absolute right-1.5 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:opacity-50"
            />
          }
        >
          <RefreshCwIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup>{gt`Refresh today's hours`}</TooltipPopup>
      </Tooltip>
    </div>
  );
});
