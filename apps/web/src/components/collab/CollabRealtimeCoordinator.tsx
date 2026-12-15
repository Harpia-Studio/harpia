import { useAtomValue } from "@effect/atom-react";
import type { CollabRealtimeEvent, EnvironmentId } from "@harpia/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  collabEnvironment,
  collabUnreadCountAtom,
  selectedCollabThreadIdAtom,
} from "../../state/collab";
import { usePrimaryEnvironment } from "../../state/environments";
import { toastManager } from "../ui/toast";

export function CollabRealtimeCoordinator() {
  const environment = usePrimaryEnvironment();
  if (!environment) return null;
  return <CollabRealtimeBridge environmentId={environment.environmentId} />;
}

function describeEvent(event: CollabRealtimeEvent, gt: ReturnType<typeof useGT>): string {
  switch (event.type) {
    case "message.created":
      return gt`New encrypted message in Collab`;
    case "pin.created":
      return gt`New spatial pin dropped on a review`;
    case "pin.replied":
      return gt`New reply on a spatial pin`;
    case "pin.updated":
      return gt`Spatial pin status updated`;
    case "revision.published":
      return gt`New design or schema revision published`;
    case "verdict.updated":
      return gt`Review verdict updated`;
    case "thread.created":
      return gt`New Collab thread created`;
    default:
      return gt`New activity in Harpia Collab`;
  }
}

function CollabRealtimeBridge({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const isOnCollab = useLocation({
    select: (loc) => loc.pathname === "/collab" || loc.pathname.startsWith("/collab/"),
  });

  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const eventResult = useAtomValue(collabEnvironment.realtimeEvent(environmentId));
  const lastProcessedRef = useRef<string | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- clears Collab unread badge when the user enters the Collab workspace
  useEffect(() => {
    if (isOnCollab) {
      appAtomRegistry.set(collabUnreadCountAtom, 0);
    }
  }, [isOnCollab]);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- reacts to real-time Collab WebSocket push events to refresh queries and fire desktop/in-app notifications
  useEffect(() => {
    if (!AsyncResult.isSuccess(eventResult)) return;
    const event = eventResult.value;
    const key = `${event.type}:${event.threadId ?? ""}:${event.timestamp}`;
    if (lastProcessedRef.current === key) return;
    lastProcessedRef.current = key;

    // Instant real-time refresh of Collab threads & active thread detail
    appAtomRegistry.refresh(collabEnvironment.threads({ environmentId, input: {} }));
    if (event.threadId) {
      appAtomRegistry.refresh(
        collabEnvironment.threadDetail({ environmentId, input: { threadId: event.threadId } }),
      );
    }
    if (event.type === "thread.member_added") {
      appAtomRegistry.refresh(collabEnvironment.members({ environmentId, input: {} }));
    }

    const isSelf = Boolean(status?.userId && event.actorId && event.actorId === status.userId);
    if (isSelf) return;

    const shouldNotify = !isOnCollab || document.hidden;
    if (!shouldNotify) return;

    if (!isOnCollab) {
      const current = appAtomRegistry.get(collabUnreadCountAtom);
      appAtomRegistry.set(collabUnreadCountAtom, current + 1);
    }

    const summary = describeEvent(event, gt);
    if (!isOnCollab && !document.hidden) {
      toastManager.add({
        type: "info",
        title: gt`Harpia Collab`,
        description: summary,
      });
    }

    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        const notification = new Notification(gt`Harpia Collab`, {
          body: summary,
          tag: `harpia-collab:${event.threadId ?? "global"}`,
        });
        notification.onclick = () => {
          window.focus();
          if (event.threadId) {
            appAtomRegistry.set(selectedCollabThreadIdAtom, event.threadId);
          }
          void navigate({ to: "/collab" });
        };
      } catch {
        // ignore browser notification restriction
      }
    }
  }, [environmentId, eventResult, gt, isOnCollab, navigate, status?.userId]);

  return null;
}
