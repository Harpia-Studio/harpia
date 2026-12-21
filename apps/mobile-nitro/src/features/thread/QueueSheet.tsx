import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { collectComposerModelMentions } from "@harpia/client-runtime/composer-model-mentions";
import { scopeThreadRef } from "@harpia/client-runtime/environment";
import { getProviderClient } from "@harpia/client-runtime/provider-clients";
import { queuedRunEditBlockedReason } from "@harpia/client-runtime/queued-run-edit";
import type { EnvironmentThreadShell } from "@harpia/client-runtime/state/shell";
import { queuedRunMoves } from "@harpia/client-runtime/state/thread-workflows";
import { resolveUserMessagePresentation } from "@harpia/client-runtime/user-message";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@harpia/contracts";
import { assistantCitationsToPlainText } from "@harpia/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@harpia/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerFileLinksToPlainText,
  restoreTrailingTokenSpace,
} from "@harpia/shared/composerInlineTokens";
import { markdownMathRanges } from "@harpia/shared/markdownMath";
import { HarpiaUIKit } from "app-harpiauikit";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { msg, plural, part } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  beginQueuedRunEdit,
  removeQueuedRun,
  reorderQueuedRun,
  resumeQueue,
  sendQueuedRunNow,
  useQueuedRunEdit,
} from "../../state/threadRun.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { loadComposerDraft } from "./Composer.tsx";
import { useMissingWorkspace } from "./useThreadWorkspace.ts";

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

type QueueAction = "steer" | "edit" | "moveUp" | "moveDown" | "remove";

const targetAtom = Atom.make<QueueTarget | null>(null).pipe(Atom.keepAlive);
const NO_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);

type QueuedRunMessage = NonNullable<
  NonNullable<
    ReturnType<typeof environmentThreadDetails.queueWorkflowAtom> extends Atom.Atom<infer R>
      ? R
      : never
  >["queuedRuns"][number]["message"]
>;

/** Who sent a queued message, as its sent form shows it in the thread. */
function QueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { attribution, senderMetadata } = resolveUserMessagePresentation(props.message);
  const linkedSender = attribution === "agent" ? props.message.linkedSender : undefined;
  const senderThreadId =
    attribution === "agent"
      ? (linkedSender?.threadId ?? props.message.senderThreadId ?? senderMetadata?.threadId)
      : undefined;
  const senderEnvironmentId =
    linkedSender?.environmentId ?? senderMetadata?.environmentId ?? props.environmentId;
  const senderShell = useAtomValue(
    senderThreadId
      ? environmentThreadShells.threadShellAtom(scopeThreadRef(senderEnvironmentId, senderThreadId))
      : NO_THREAD_SHELL_ATOM,
  );
  const agentTitle =
    senderShell?.title.trim() ||
    senderMetadata?.title?.trim() ||
    linkedSender?.title.trim() ||
    m(msg("Agent"));
  const agentDriverLabel = senderMetadata?.driverKind
    ? (getProviderClient(senderMetadata.driverKind)?.label ?? senderMetadata.driverKind.trim())
    : undefined;
  const agentDetails = [
    senderMetadata?.projectName?.trim(),
    agentDriverLabel,
    senderMetadata?.model?.trim(),
    senderMetadata?.viaCli ? m(msg("via CLI")) : undefined,
  ]
    .filter((item): item is string => Boolean(item))
    .join(" · ");
  const sender =
    attribution === "automation"
      ? { icon: "calendar.badge.clock" as const, label: m(msg("Automation")) }
      : attribution === "agent"
        ? {
            icon: "bubble.left.and.bubble.right" as const,
            label: agentDetails ? `${agentTitle} · ${agentDetails}` : agentTitle,
          }
        : attribution === "harpia"
          ? { icon: null, label: m(msg("Sent by Harpia")) }
          : null;
  if (sender === null) return null;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {sender.icon ? <Icon name={sender.icon} size={11} color={theme.muted} /> : null}
      <Text
        fontSize={11}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {sender.label}
      </Text>
    </View>
  );
}

/** apps/mobile's queue row text: references and citations as plain text, bootstrap prompts blank. */
function queuedDisplayText(text: string): string {
  return isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : assistantCitationsToPlainText(
        composerFileLinksToPlainText(
          replaceComposerContextReferences(text, (reference) => reference.label),
        ),
      ).trim();
}

function QueueContent() {
  const target = useAtomValue(targetAtom);
  return target === null ? null : <ThreadQueue target={target} />;
}

/** apps/mobile's ThreadQueueSheet: the thread's queued messages, to send now, edit or remove. */
function ThreadQueue(props: { readonly target: QueueTarget }) {
  const theme = useTheme();
  const m = useMessages();
  const { target } = props;
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(target));
  const workspaceMissing = useMissingWorkspace(shell) !== null;
  const editing = useQueuedRunEdit(target);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [resuming, setResuming] = useState(false);
  const [failure, setFailure] = useState<{ reason: string; move?: boolean } | null>(null);
  const queuedRuns = workflow?.queuedRuns ?? [];
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const movesFor = (index: number) => (canOperate ? queuedRunMoves(queuedRuns, index, m) : []);
  const editBlockedReason = queuedRunEditBlockedReason(
    { openQuestionCount: pendingRequests?.userInputs.length ?? 0 },
    m,
  );
  const offersSend = workflow?.canPromoteToSteer === true || workflow?.canSendNow === true;

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // Closes the native sheet once the server-side queue empties after it had runs.
  useEffect(() => {
    if (queuedRuns.length > 0) hadQueuedRuns.current = true;
    else if (hadQueuedRuns.current) uikit().dismissSheet();
  }, [queuedRuns.length]);

  const act = async (runId: RunId, action: QueueAction) => {
    if (resuming || busyRunId !== null) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    const entry = queuedRuns[index];
    if (entry === undefined) return;
    if (action === "edit") {
      if (editBlockedReason !== null) return;
      const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target));
      const followsThreadSelection = entry.message?.followsThreadSelection === true;
      const originalText = restoreTrailingTokenSpace(
        stripAttachmentOnlyBootstrapPrompt(entry.text),
        (text) => [
          ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
          ...collectComposerModelMentions(text).filter((mention) =>
            /\s/u.test(text[mention.end] ?? ""),
          ),
        ],
      );
      beginQueuedRunEdit(target, {
        runId,
        messageId: entry.messageId,
        originalText,
        existingAttachments: entry.attachments,
        context: entry.context,
        followsThreadSelection,
        modelSelection: followsThreadSelection
          ? (thread?.projection.thread.modelSelection ?? entry.run.modelSelection)
          : entry.run.modelSelection,
      });
      loadComposerDraft(target, originalText);
      uikit().dismissSheet();
      return;
    }
    const beforeRunId = movesFor(index).find(({ id }) => id === action)?.beforeRunId;
    if (action !== "steer" && action !== "remove" && beforeRunId === undefined) return;
    if (action === "steer" && workspaceMissing) return;
    setBusyRunId(runId);
    setFailure(null);
    const result =
      beforeRunId !== undefined
        ? await reorderQueuedRun(target, runId, beforeRunId)
        : action === "remove"
          ? await removeQueuedRun(target, runId)
          : await sendQueuedRunNow(target, runId);
    setBusyRunId(null);
    if (action !== "remove" && result?._tag === "Failure") {
      const reason = Cause.pretty(result.cause).split("\n")[0] ?? mNow(msg("Try again."));
      setFailure({ reason, move: beforeRunId !== undefined });
    }
  };

  return (
    <ScrollPage paddingHorizontal={20} paddingTop={8} paddingBottom={24} background={theme.sheet}>
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View key="held" layout={{ gap: 8, paddingTop: 12, paddingBottom: 12 }}>
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Queue paused"))}
          </Text>
          <Button
            label={m(msg("Resume queue"))}
            disabled={workspaceMissing || resuming || busyRunId !== null}
            onPress={() => {
              if (workspaceMissing) return;
              setResuming(true);
              void resumeQueue(target).then((result) => {
                setResuming(false);
                if (result._tag === "Failure") {
                  const reason =
                    Cause.pretty(result.cause).split("\n")[0] ?? mNow(msg("Try again."));
                  setFailure({ reason });
                }
              });
            }}
          />
        </View>
      ) : null}
      {failure === null ? null : (
        <Text key="failure" fontSize={14} color={theme.danger} layout={{ paddingTop: 12 }}>
          {failure.move
            ? failure.reason
            : m(msg`Could not send queued message. ${{ reason: failure.reason }}`)}
        </Text>
      )}
      {editBlockedReason !== null && queuedRuns.length > 0 ? (
        <Text
          key="blocked"
          fontSize={14}
          color={theme.muted}
          layout={{ paddingTop: 12, paddingBottom: 12 }}
        >
          {editBlockedReason}
        </Text>
      ) : null}
      {queuedRuns.length === 0 ? (
        <Text
          key="empty"
          fontSize={14}
          color={theme.muted}
          textAlign="center"
          layout={{ paddingTop: 24 }}
        >
          {m(msg("No messages waiting in this queue."))}
        </Text>
      ) : null}
      {queuedRuns.map(({ run, text, attachments, context, message, startsOwnTurn }, index) => {
        const isEditing = editing?.runId === run.id;
        const busy = resuming || busyRunId !== null;
        const canSteer =
          !workspaceMissing &&
          (workflow?.canPromoteToSteer ?? false) &&
          (!startsOwnTurn || workflow?.promoteSkipsCompaction === true);
        const canSend =
          !busy && !workspaceMissing && (canSteer || (workflow?.canSendNow ?? false)) && !isEditing;
        const canEdit =
          !busy && !isEditing && context?.guest === undefined && editBlockedReason === null;
        const displayText = queuedDisplayText(text);
        const title =
          displayText ||
          (attachments.length > 0 ? m(msg("Attachments")) : m(msg("Queued message")));
        return (
          <View key={run.id}>
            <View layout={{ flexDirection: "row", alignItems: "center" }}>
              <Pressable
                onPress={() => void act(run.id, "edit")}
                layout={{
                  flex: 1,
                  minHeight: 56,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  {message ? (
                    <QueuedRunSender environmentId={target.environmentId} message={message} />
                  ) : null}
                  <Text
                    fontSize={14}
                    color={isEditing ? theme.muted : theme.foreground}
                    numberOfLines={1}
                    iosRenderer="label"
                  >
                    {context?.guest === undefined ? title : `${context.guest.name}  ${title}`}
                  </Text>
                </View>
                {isEditing ? (
                  <Text fontSize={11} color={theme.primary}>
                    {m(
                      msg({ context: "status badge on the queued message being edited" })`Editing`,
                    ).toLocaleUpperCase()}
                  </Text>
                ) : null}
                <MenuOverlay
                  accessibilityTitle={m(msg`Actions for queued message ${{ number: index + 1 }}`)}
                  items={[
                    ...(offersSend
                      ? [
                          {
                            id: "steer",
                            title: m(msg("Send now")),
                            systemImage: "arrow.up",
                            disabled: !canSend,
                            group: "",
                            on: false,
                          },
                        ]
                      : []),
                    ...movesFor(index).map(({ id, title, beforeRunId }) => ({
                      id,
                      title,
                      systemImage: id === "moveUp" ? "chevron.up" : "chevron.down",
                      disabled: busy || beforeRunId === undefined,
                      group: "",
                      on: false,
                    })),
                    {
                      id: "edit",
                      title: m(msg({ context: "verb, menu action" })`Edit`),
                      systemImage: "pencil",
                      disabled: !canEdit,
                      group: "",
                      on: false,
                    },
                    {
                      id: "remove",
                      title: m(msg({ context: "verb, menu action" })`Remove`),
                      destructive: true,
                      disabled: busy,
                      group: "",
                      on: false,
                    },
                  ]}
                  onSelect={(id) => void act(run.id, id as QueueAction)}
                  onPress={() => void act(run.id, "edit")}
                />
              </Pressable>
              {offersSend ? (
                <Pressable
                  onPress={() => {
                    if (canSend) void act(run.id, "steer");
                  }}
                  layout={{ paddingLeft: 16, alignSelf: "stretch", justifyContent: "center" }}
                >
                  <View
                    layout={{
                      minHeight: 36,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingLeft: 16,
                      paddingRight: 16,
                    }}
                    style={{
                      background: theme.primary,
                      cornerRadius: 18,
                      opacity: canSend ? 1 : 0.4,
                    }}
                  >
                    <Icon name="arrow.up" size={13} color={theme.primaryForeground} />
                    <Text fontSize={14} fontWeight="medium" color={theme.primaryForeground}>
                      {m(msg("Send now"))}
                    </Text>
                  </View>
                </Pressable>
              ) : null}
            </View>
            <View layout={{ height: 1 }} style={{ background: theme.border }} />
          </View>
        );
      })}
    </ScrollPage>
  );
}

let native: HarpiaUIKit | undefined;
const uikit = () => (native ??= new HarpiaUIKit());
let sheet: ViewController | undefined;

/** Opens the native "Queued" sheet for a thread. Its React root is created once and reused. */
export function openQueueSheet(target: QueueTarget): void {
  appAtomRegistry.set(targetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <QueueContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg({ context: "title of the queued messages sheet" })`Queued`),
    "",
    () => {},
    () => appAtomRegistry.set(targetAtom, null),
  );
}

/** apps/mobile's queue pill above the composer: "N queued", opening the queue sheet. */
export function QueuedPill(props: { readonly target: QueueTarget; readonly count: number }) {
  const theme = useTheme();
  const m = useMessages();
  if (props.count === 0) return null;
  return (
    <View layout={{ alignItems: "center" }}>
      <Pressable onPress={() => openQueueSheet(props.target)}>
        <GlassSurface
          cornerRadius={22}
          interactive
          layout={{
            height: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          <Icon name="list.number" size={13} color={theme.foreground} />
          <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
            {m(
              msg`${plural({ count: props.count }, { other: part`${{ count: props.count }} queued` })}`,
            )}
          </Text>
        </GlassSurface>
      </Pressable>
    </View>
  );
}
