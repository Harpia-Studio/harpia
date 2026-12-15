import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@harpia/client-runtime/state/runtime";
import type { EnvironmentId } from "@harpia/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, PlusIcon, Share2Icon, UsersIcon } from "lucide-react";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { collabEnvironment, selectedCollabThreadIdAtom } from "../../state/collab";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

export function ShareToCollabButton(props: {
  readonly environmentId: EnvironmentId;
  readonly domain: "ui" | "db";
  readonly title: string;
  readonly manifestAttachmentId: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environmentId, domain, title, manifestAttachmentId } = props;

  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const threadsResult = useAtomValue(collabEnvironment.threads({ environmentId, input: {} }));
  const membersResult = useAtomValue(collabEnvironment.members({ environmentId, input: {} }));

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const threads = AsyncResult.isSuccess(threadsResult) ? threadsResult.value : [];
  const members = AsyncResult.isSuccess(membersResult) ? membersResult.value : [];

  const runCreateThread = (args: Parameters<typeof collabEnvironment.createThread.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.createThread, args);
  const runPublish = (args: Parameters<typeof collabEnvironment.publishRevision.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.publishRevision, args);

  const [busy, setBusy] = useState(false);
  const [sharedOk, setSharedOk] = useState(false);

  const handlePublishToThread = async (threadId: string) => {
    setBusy(true);
    setSharedOk(false);
    const exit = await runPublish({
      environmentId,
      input: {
        threadId,
        domain,
        title,
        manifestAttachmentId,
      },
    });
    setBusy(false);
    if (exit._tag === "Success") {
      setSharedOk(true);
      appAtomRegistry.set(selectedCollabThreadIdAtom, threadId);
      void navigate({ to: "/collab" });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to share to Collab`,
        description: String(exit.cause),
      });
    }
  };

  const handleCreateAndShare = async () => {
    setBusy(true);
    setSharedOk(false);
    const created = await runCreateThread({
      environmentId,
      input: {
        title,
        memberUserIds: members.map((m) => m.userId),
      },
    });
    if (created._tag === "Success") {
      const published = await runPublish({
        environmentId,
        input: {
          threadId: created.value.threadId,
          domain,
          title,
          manifestAttachmentId,
        },
      });
      if (published._tag === "Success") {
        setSharedOk(true);
        appAtomRegistry.set(selectedCollabThreadIdAtom, created.value.threadId);
        void navigate({ to: "/collab" });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to publish revision to Collab`,
          description: String(published.cause),
        });
      }
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to create Collab thread`,
        description: String(created.cause),
      });
    }
    setBusy(false);
  };

  if (!status?.connected) {
    return (
      <Button
        size="xs"
        variant="ghost"
        aria-label={gt`Share to Collab`}
        title={gt`Connect Collab Server in Settings`}
        onClick={() => void navigate({ to: "/settings/collab" })}
      >
        <Share2Icon className="size-3.5" />
      </Button>
    );
  }

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            aria-label={gt`Share to Collab`}
            title={gt`Share to Collab`}
          />
        }
      >
        {sharedOk ? (
          <CheckIcon className="size-3.5 text-success" />
        ) : (
          <Share2Icon className="size-3.5" />
        )}
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuGroup>
          <MenuGroupLabel>
            <T>Share to Collab</T>
          </MenuGroupLabel>
          <MenuItem onClick={() => void handleCreateAndShare()}>
            <PlusIcon className="size-3.5" />
            <span>
              <T>
                New thread: <Var>{title}</Var>
              </T>
            </span>
          </MenuItem>
        </MenuGroup>
        {threads.length > 0 ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                <T>Existing threads</T>
              </MenuGroupLabel>
              {threads.slice(0, 8).map((thread) => (
                <MenuItem
                  key={thread.threadId}
                  onClick={() => void handlePublishToThread(thread.threadId)}
                >
                  <UsersIcon className="size-3.5" />
                  <span className="truncate">{thread.title}</span>
                </MenuItem>
              ))}
            </MenuGroup>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
