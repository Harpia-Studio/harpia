import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@harpia/client-runtime/state/runtime";
import type { EnvironmentId } from "@harpia/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";

import { RefreshControl } from "../../components/ui/RefreshControl";

import { appAtomRegistry } from "../../state/atom-registry";
import { collabEnvironment } from "../../state/collab";
import { workspaceConnections } from "../../state/workspace";

export function CollabScreen() {
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const environmentId = environments[0]?.environmentId ?? null;
  const isDark = useColorScheme() !== "light";
  const fg = isDark ? "#f4f4f5" : "#18181b";
  const muted = isDark ? "#a1a1aa" : "#52525b";
  const bg = isDark ? "#09090b" : "#ffffff";

  if (!environmentId) {
    return (
      <View style={[styles.empty, { backgroundColor: bg }]}>
        <Text style={[styles.title, { color: fg }]}>
          <T>Harpia Collab</T>
        </Text>
        <Text style={[styles.subtitle, { color: muted }]}>
          <T>Connect to a Harpia server to view Collab threads.</T>
        </Text>
      </View>
    );
  }

  return <CollabScreenConnected environmentId={environmentId} isDark={isDark} />;
}

function CollabScreenConnected(props: {
  readonly environmentId: EnvironmentId;
  readonly isDark: boolean;
}) {
  const gt = useGT();
  const { environmentId, isDark } = props;
  const fg = isDark ? "#f4f4f5" : "#18181b";
  const muted = isDark ? "#a1a1aa" : "#52525b";
  const bg = isDark ? "#09090b" : "#ffffff";
  const border = isDark ? "#27272a" : "#e4e4e7";

  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const threadsResult = useAtomValue(collabEnvironment.threads({ environmentId, input: {} }));

  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  if (AsyncResult.isInitial(statusResult)) {
    return (
      <View style={[styles.empty, { backgroundColor: bg }]}>
        <Text style={[styles.subtitle, { color: muted }]}>
          <T>Loading Collab...</T>
        </Text>
      </View>
    );
  }

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const threads = AsyncResult.isSuccess(threadsResult) ? threadsResult.value : [];
  const activeThreadId = selectedThreadId ?? threads[0]?.threadId ?? null;

  if (!status?.connected) {
    return (
      <View style={[styles.empty, { backgroundColor: bg }]}>
        <Text style={[styles.title, { color: fg }]}>
          <T>Harpia Collab</T>
        </Text>
        <Text style={[styles.subtitle, { color: muted }]}>
          <T>Connect to a Collab Server from Harpia Desktop Settings first.</T>
        </Text>
      </View>
    );
  }

  const handleRefresh = () => {
    setRefreshing(true);
    appAtomRegistry.refresh(collabEnvironment.status({ environmentId, input: {} }));
    appAtomRegistry.refresh(collabEnvironment.threads({ environmentId, input: {} }));
    if (activeThreadId) {
      appAtomRegistry.refresh(
        collabEnvironment.threadDetail({ environmentId, input: { threadId: activeThreadId } }),
      );
    }
    setRefreshing(false);
  };

  return (
    <ScrollView
      style={[styles.container, { backgroundColor: bg }]}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />}
    >
      <Text style={[styles.heading, { color: fg }]}>
        {gt`Collab Threads`} ({threads.length})
      </Text>
      <View style={styles.threadList}>
        {threads.map((thread) => (
          <Pressable
            key={thread.threadId}
            onPress={() => setSelectedThreadId(thread.threadId)}
            style={[
              styles.threadCard,
              { borderColor: thread.threadId === activeThreadId ? "#6366f1" : border },
            ]}
          >
            <Text style={[styles.threadTitle, { color: fg }]}>{thread.title}</Text>
            <Text style={[styles.meta, { color: muted }]}>
              {thread.memberCount} · r{thread.revisionCount} · {thread.openPinCount}
            </Text>
          </Pressable>
        ))}
      </View>

      {activeThreadId ? (
        <CollabThreadDetailMobile
          key={activeThreadId}
          environmentId={environmentId}
          threadId={activeThreadId}
          fg={fg}
          muted={muted}
          border={border}
        />
      ) : null}
    </ScrollView>
  );
}

function CollabThreadDetailMobile(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly fg: string;
  readonly muted: string;
  readonly border: string;
}) {
  const gt = useGT();
  const { environmentId, threadId, fg, muted, border } = props;
  const detailResult = useAtomValue(
    collabEnvironment.threadDetail({ environmentId, input: { threadId } }),
  );
  const detail = AsyncResult.isSuccess(detailResult) ? detailResult.value : null;

  const [messageDraft, setMessageDraft] = useState("");
  const [pinReplyDrafts, setPinReplyDrafts] = useState<Readonly<Record<string, string>>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [replyingPinId, setReplyingPinId] = useState<string | null>(null);

  if (AsyncResult.isFailure(detailResult)) {
    return (
      <View style={styles.section}>
        <Text style={styles.errorText}>
          <T>Failed to load Collab thread.</T>
        </Text>
        <Pressable
          style={styles.sendBtn}
          onPress={() =>
            appAtomRegistry.refresh(
              collabEnvironment.threadDetail({ environmentId, input: { threadId } }),
            )
          }
        >
          <Text style={styles.btnText}>
            <T>Retry</T>
          </Text>
        </Pressable>
      </View>
    );
  }

  if (!detail) return null;

  const latestRevision =
    detail.revisions.length > 0 ? detail.revisions[detail.revisions.length - 1] : null;
  const revisionVerdicts = latestRevision
    ? detail.verdicts.filter((v) => v.revisionId === latestRevision.revisionId)
    : [];

  return (
    <View style={styles.section}>
      <Text style={[styles.heading, { color: fg }]}>{detail.thread.title}</Text>
      {actionError ? <Text style={styles.errorText}>{actionError}</Text> : null}

      {latestRevision ? (
        <View style={styles.row}>
          <Pressable
            style={styles.approveBtn}
            onPress={async () => {
              setActionError(null);
              const exit = await runAtomCommand(appAtomRegistry, collabEnvironment.setVerdict, {
                environmentId,
                input: {
                  threadId: detail.thread.threadId,
                  revisionId: latestRevision.revisionId,
                  verdict: "approved",
                },
              });
              if (exit._tag === "Failure") setActionError(String(exit.cause));
            }}
          >
            <Text style={styles.btnText}>
              <T>Approve</T>
            </Text>
          </Pressable>
          <Pressable
            style={styles.changesBtn}
            onPress={async () => {
              setActionError(null);
              const exit = await runAtomCommand(appAtomRegistry, collabEnvironment.setVerdict, {
                environmentId,
                input: {
                  threadId: detail.thread.threadId,
                  revisionId: latestRevision.revisionId,
                  verdict: "changes_requested",
                },
              });
              if (exit._tag === "Failure") setActionError(String(exit.cause));
            }}
          >
            <Text style={styles.btnText}>
              <T>Request Changes</T>
            </Text>
          </Pressable>
        </View>
      ) : null}

      {revisionVerdicts.length > 0 ? (
        <View style={styles.row}>
          {revisionVerdicts.map((v) => (
            <Text key={v.verdictId} style={[styles.meta, { color: muted }]}>
              {v.authorName}: {v.verdict}
            </Text>
          ))}
        </View>
      ) : null}

      <Text style={[styles.subheading, { color: fg }]}>
        {gt`Spatial Pins`} ({detail.pins.length})
      </Text>
      {detail.pins.map((pin) => {
        const draft = pinReplyDrafts[pin.pinId] ?? "";
        return (
          <View key={pin.pinId} style={[styles.pinCard, { borderColor: border }]}>
            <Text style={[styles.pinAuthor, { color: fg }]}>
              {pin.authorName} · {pin.status}
            </Text>
            <Text style={[styles.body, { color: fg }]}>{pin.comment}</Text>
            {pin.replies.map((reply) => (
              <Text key={reply.replyId} style={[styles.reply, { color: muted }]}>
                {reply.authorName}: {reply.body}
              </Text>
            ))}
            <View style={styles.row}>
              <TextInput
                style={[styles.input, { color: fg, borderColor: border }]}
                placeholderTextColor={muted}
                value={draft}
                onChangeText={(text) =>
                  setPinReplyDrafts((prev) => ({ ...prev, [pin.pinId]: text }))
                }
                placeholder={gt`Reply to pin...`}
              />
              <Pressable
                style={styles.sendBtn}
                disabled={replyingPinId === pin.pinId}
                onPress={async () => {
                  if (replyingPinId === pin.pinId || !draft.trim()) return;
                  setReplyingPinId(pin.pinId);
                  setActionError(null);
                  const exit = await runAtomCommand(appAtomRegistry, collabEnvironment.replyPin, {
                    environmentId,
                    input: {
                      threadId: detail.thread.threadId,
                      pinId: pin.pinId,
                      body: draft.trim(),
                    },
                  });
                  setReplyingPinId(null);
                  if (exit._tag === "Success") {
                    setPinReplyDrafts((prev) => ({ ...prev, [pin.pinId]: "" }));
                  } else {
                    setActionError(String(exit.cause));
                  }
                }}
              >
                <Text style={styles.btnText}>
                  <T>Reply</T>
                </Text>
              </Pressable>
            </View>
          </View>
        );
      })}

      <Text style={[styles.subheading, { color: fg }]}>
        {gt`Discussion`} ({detail.messages.length})
      </Text>
      {detail.messages.map((msg) => (
        <View key={msg.messageId} style={[styles.msgCard, { borderColor: border }]}>
          <Text style={[styles.pinAuthor, { color: fg }]}>{msg.authorName}</Text>
          <Text style={[styles.body, { color: fg }]}>{msg.body}</Text>
        </View>
      ))}

      <View style={styles.row}>
        <TextInput
          style={[styles.input, { color: fg, borderColor: border }]}
          placeholderTextColor={muted}
          value={messageDraft}
          onChangeText={setMessageDraft}
          placeholder={gt`Write a message...`}
        />
        <Pressable
          style={styles.sendBtn}
          disabled={sendingMessage}
          onPress={async () => {
            if (sendingMessage || !messageDraft.trim()) return;
            setSendingMessage(true);
            setActionError(null);
            const exit = await runAtomCommand(appAtomRegistry, collabEnvironment.sendMessage, {
              environmentId,
              input: {
                threadId: detail.thread.threadId,
                body: messageDraft.trim(),
              },
            });
            setSendingMessage(false);
            if (exit._tag === "Success") {
              setMessageDraft("");
            } else {
              setActionError(String(exit.cause));
            }
          }}
        >
          <Text style={styles.btnText}>
            <T>Send</T>
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, gap: 12 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 6 },
  title: { fontSize: 16, fontWeight: "600" },
  subtitle: { fontSize: 13, textAlign: "center" },
  heading: { fontSize: 15, fontWeight: "600" },
  subheading: { fontSize: 13, fontWeight: "600", marginTop: 8 },
  threadList: { gap: 8 },
  threadCard: { padding: 10, borderRadius: 8, borderWidth: 1 },
  threadTitle: { fontSize: 14, fontWeight: "500" },
  meta: { fontSize: 11, marginTop: 2 },
  section: { gap: 8, marginTop: 8 },
  row: { flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" },
  approveBtn: {
    backgroundColor: "#16a34a",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 6,
  },
  changesBtn: {
    backgroundColor: "#d97706",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 6,
  },
  sendBtn: {
    backgroundColor: "#4f46e5",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 6,
  },
  btnText: { color: "#fff", fontSize: 12, fontWeight: "600" },
  errorText: { color: "#ef4444", fontSize: 12 },
  pinCard: { padding: 10, borderRadius: 8, borderWidth: 1, gap: 4 },
  msgCard: { padding: 10, borderRadius: 8, borderWidth: 1, gap: 2 },
  pinAuthor: { fontSize: 12, fontWeight: "600" },
  body: { fontSize: 13 },
  reply: { fontSize: 12, paddingLeft: 8 },
  input: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 13,
  },
});
