import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@harpia/client-runtime/state/runtime";
import type { EnvironmentId } from "@harpia/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { collabEnvironment } from "../../state/collab.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Note, SettingsPage } from "../settings/controls.tsx";

export function CollabScreen() {
  const m = useMessages();
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const environmentId = environments[0]?.environmentId ?? null;

  if (!environmentId) {
    return (
      <SettingsPage>
        <Note>{m(msg("Connect to a Harpia server to view Collab threads."))}</Note>
      </SettingsPage>
    );
  }

  return <CollabScreenConnected environmentId={environmentId} />;
}

function CollabScreenConnected(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const { environmentId } = props;
  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const threadsResult = useAtomValue(collabEnvironment.threads({ environmentId, input: {} }));
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);

  if (AsyncResult.isInitial(statusResult)) {
    return (
      <SettingsPage>
        <Note>{m(msg("Loading Collab..."))}</Note>
      </SettingsPage>
    );
  }

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const threads = AsyncResult.isSuccess(threadsResult) ? threadsResult.value : [];
  const activeThreadId = selectedThreadId ?? threads[0]?.threadId ?? null;

  if (!status?.connected) {
    return (
      <SettingsPage>
        <Note>{m(msg("Connect to a Collab Server from Harpia Desktop Settings first."))}</Note>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage>
      <GroupedSection title={`${m(msg("Collab Threads"))} (${threads.length})`}>
        <GroupedRow
          title={m(msg("Refresh"))}
          onPress={() => {
            appAtomRegistry.refresh(collabEnvironment.threads({ environmentId, input: {} }));
            if (activeThreadId) {
              appAtomRegistry.refresh(
                collabEnvironment.threadDetail({
                  environmentId,
                  input: { threadId: activeThreadId },
                }),
              );
            }
          }}
        />
        {threads.length === 0 ? (
          <Note>{m(msg("No Collab threads yet."))}</Note>
        ) : (
          threads.map((thread) => (
            <GroupedRow
              key={thread.threadId}
              title={thread.title}
              subtitle={`r${thread.revisionCount} · ${thread.openPinCount}`}
              onPress={() => setSelectedThreadId(thread.threadId)}
            />
          ))
        )}
      </GroupedSection>

      {activeThreadId ? (
        <CollabThreadDetailNitro environmentId={environmentId} threadId={activeThreadId} />
      ) : null}
    </SettingsPage>
  );
}

function CollabThreadDetailNitro(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const m = useMessages();
  const { environmentId, threadId } = props;
  const detailResult = useAtomValue(
    collabEnvironment.threadDetail({ environmentId, input: { threadId } }),
  );
  const detail = AsyncResult.isSuccess(detailResult) ? detailResult.value : null;
  if (AsyncResult.isFailure(detailResult)) {
    return (
      <GroupedSection title={m(msg("Error"))}>
        <GroupedRow
          title={m(msg("Failed to load Collab thread"))}
          subtitle={m(msg("Tap to retry"))}
          onPress={() =>
            appAtomRegistry.refresh(
              collabEnvironment.threadDetail({ environmentId, input: { threadId } }),
            )
          }
        />
      </GroupedSection>
    );
  }
  if (!detail) return null;

  const latestRevision =
    detail.revisions.length > 0 ? detail.revisions[detail.revisions.length - 1] : null;
  const revisionVerdicts = latestRevision
    ? detail.verdicts.filter((v) => v.revisionId === latestRevision.revisionId)
    : [];

  return (
    <>
      {latestRevision ? (
        <GroupedSection title={m(msg("Review Verdict"))}>
          <GroupedRow
            title={m(msg("Approve"))}
            onPress={() =>
              void runAtomCommand(appAtomRegistry, collabEnvironment.setVerdict, {
                environmentId,
                input: {
                  threadId: detail.thread.threadId,
                  revisionId: latestRevision.revisionId,
                  verdict: "approved",
                },
              })
            }
          />
          <GroupedRow
            title={m(msg("Request Changes"))}
            onPress={() =>
              void runAtomCommand(appAtomRegistry, collabEnvironment.setVerdict, {
                environmentId,
                input: {
                  threadId: detail.thread.threadId,
                  revisionId: latestRevision.revisionId,
                  verdict: "changes_requested",
                },
              })
            }
          />
          {revisionVerdicts.map((v) => (
            <GroupedRow key={v.verdictId} title={v.authorName} subtitle={v.verdict} />
          ))}
        </GroupedSection>
      ) : null}

      <GroupedSection title={`${m(msg("Spatial Pins"))} (${detail.pins.length})`}>
        {detail.pins.length === 0 ? (
          <Note>{m(msg("No spatial pins on this thread."))}</Note>
        ) : (
          detail.pins.map((pin) => (
            <GroupedRow
              key={pin.pinId}
              title={`${pin.authorName} · ${pin.status}`}
              subtitle={pin.comment}
            />
          ))
        )}
      </GroupedSection>

      <GroupedSection title={`${m(msg("Discussion"))} (${detail.messages.length})`}>
        {detail.messages.length === 0 ? (
          <Note>{m(msg("No messages yet."))}</Note>
        ) : (
          detail.messages.map((message) => (
            <GroupedRow
              key={message.messageId}
              title={message.authorName}
              subtitle={message.body}
            />
          ))
        )}
      </GroupedSection>
    </>
  );
}
