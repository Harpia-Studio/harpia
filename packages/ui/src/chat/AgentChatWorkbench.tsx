import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentAccountRecord,
  AgentDefinition,
  ArtifactKind,
  ArtifactRecord,
  ChatMessageRecord,
  ChatQueueItem,
  ChatSessionRecord,
  ChatSessionStatus,
  HarpiaTransport,
  RewindCheckpointRecord,
} from "@harpia/protocol";
import {
  Bot,
  FileText,
  GitBranch,
  History,
  KeyRound,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";

interface AgentChatWorkbenchProps {
  transport: HarpiaTransport;
  workspaceId: string;
  isGitWorkspace: boolean;
  isSleeping?: boolean;
  onLaunchedTerminal?: () => void;
  onCheckpointRestored?: () => void;
}

type SidePanelTab = "checkpoints" | "accounts" | "artifacts";

function buildSafeHtmlSrcDoc(rawHtml: string): string {
  const csp =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(rawHtml, "text/html");
    for (const el of Array.from(doc.querySelectorAll("meta, base, script"))) {
      el.remove();
    }
    return `<!doctype html><html><head>${csp}</head><body>${doc.body.innerHTML}</body></html>`;
  }
  const escaped = rawHtml
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<!doctype html><html><head>${csp}</head><body><pre>${escaped}</pre></body></html>`;
}

export function AgentChatWorkbench({
  transport,
  workspaceId,
  isGitWorkspace,
  isSleeping = false,
  onLaunchedTerminal,
  onCheckpointRestored,
}: AgentChatWorkbenchProps) {
  const [catalog, setCatalog] = useState<AgentDefinition[]>([]);
  const [sessions, setSessions] = useState<ChatSessionRecord[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageRecord[]>([]);
  const [queue, setQueue] = useState<ChatQueueItem[]>([]);
  const [checkpoints, setCheckpoints] = useState<RewindCheckpointRecord[]>([]);
  const [accounts, setAccounts] = useState<AgentAccountRecord[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);

  const [newAgentId, setNewAgentId] = useState<string>("claude");
  const [newAccountId, setNewAccountId] = useState<string>("");
  const [composerText, setComposerText] = useState<string>("");
  const [checkpointBeforeSend, setCheckpointBeforeSend] = useState<boolean>(false);
  const [sideTab, setSideTab] = useState<SidePanelTab>("checkpoints");

  const [newAcctLabel, setNewAcctLabel] = useState<string>("");
  const [newArtifactTitle, setNewArtifactTitle] = useState<string>("");
  const [newArtifactKind, setNewArtifactKind] = useState<ArtifactKind>("markdown");
  const [newArtifactContent, setNewArtifactContent] = useState<string>("");

  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const sessionsSeqRef = useRef<number>(0);
  const detailSeqRef = useRef<number>(0);

  const selectedSession = sessions.find((s) => s.id === selectedSessionId) ?? null;
  const selectedArtifact = artifacts.find((a) => a.id === selectedArtifactId) ?? null;

  const loadWorkspaceData = useCallback(async () => {
    const seq = ++sessionsSeqRef.current;
    setError(null);
    const [catRes, sessRes, acctRes, artRes] = await Promise.allSettled([
      transport.call<AgentDefinition[]>("agent.catalog", {}),
      transport.call<ChatSessionRecord[]>("chat.list", {
        workspaceId,
        includeArchived: false,
      }),
      transport.call<AgentAccountRecord[]>("account.list", { provider: null }),
      transport.call<ArtifactRecord[]>("artifact.list", {
        workspaceId,
        sessionId: null,
      }),
    ]);
    if (seq !== sessionsSeqRef.current) return;
    if (catRes.status === "fulfilled") {
      setCatalog(catRes.value);
    }
    if (sessRes.status === "fulfilled") {
      setSessions(sessRes.value);
      setSelectedSessionId((prev) =>
        prev && sessRes.value.some((s) => s.id === prev)
          ? prev
          : (sessRes.value[0]?.id ?? null)
      );
    } else {
      setError(sessRes.reason instanceof Error ? sessRes.reason.message : String(sessRes.reason));
    }
    if (acctRes.status === "fulfilled") {
      setAccounts(acctRes.value);
    }
    if (artRes.status === "fulfilled") {
      setArtifacts(artRes.value);
    }
  }, [transport, workspaceId]);

  const loadSessionDetail = useCallback(
    async (sessionId: string) => {
      const seq = ++detailSeqRef.current;
      const [msgRes, qRes, ckptRes] = await Promise.allSettled([
        transport.call<ChatMessageRecord[]>("chat.messages", { sessionId }),
        transport.call<ChatQueueItem[]>("chat.queueList", { sessionId }),
        transport.call<RewindCheckpointRecord[]>("chat.checkpointList", { sessionId }),
      ]);
      if (seq !== detailSeqRef.current) return;
      const errs: string[] = [];
      if (msgRes.status === "fulfilled") {
        setMessages(msgRes.value);
      } else {
        setMessages([]);
        errs.push(msgRes.reason instanceof Error ? msgRes.reason.message : String(msgRes.reason));
      }
      if (qRes.status === "fulfilled") {
        setQueue(qRes.value);
      } else {
        setQueue([]);
        errs.push(qRes.reason instanceof Error ? qRes.reason.message : String(qRes.reason));
      }
      if (ckptRes.status === "fulfilled") {
        setCheckpoints(ckptRes.value);
      } else {
        setCheckpoints([]);
        errs.push(
          ckptRes.reason instanceof Error ? ckptRes.reason.message : String(ckptRes.reason)
        );
      }
      if (errs.length > 0) {
        setError(errs[0] ?? null);
      }
    },
    [transport]
  );

  useEffect(() => {
    void loadWorkspaceData();
  }, [isSleeping, loadWorkspaceData]);

  useEffect(() => {
    if (selectedSessionId) {
      void loadSessionDetail(selectedSessionId);
    } else {
      detailSeqRef.current += 1;
      setMessages([]);
      setQueue([]);
      setCheckpoints([]);
    }
  }, [loadSessionDetail, selectedSessionId]);

  const handleCreateSession = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await transport.call<ChatSessionRecord>("chat.create", {
        workspaceId,
        agentId: newAgentId,
        accountId: newAccountId || null,
        title: null,
      });
      await loadWorkspaceData();
      setSelectedSessionId(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchPty = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.call("agent.launch", {
        workspaceId,
        agentId: newAgentId,
        accountId: newAccountId || null,
        prompt: composerText.trim() || null,
        cols: 120,
        rows: 34,
      });
      setComposerText("");
      onLaunchedTerminal?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendMessage = async (asQueue: boolean) => {
    if (!selectedSession || !composerText.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (asQueue) {
        await transport.call("chat.enqueue", {
          sessionId: selectedSession.id,
          content: composerText.trim(),
        });
      } else {
        await transport.call("chat.send", {
          sessionId: selectedSession.id,
          role: "user",
          content: composerText.trim(),
          toolName: null,
          createCheckpoint: isGitWorkspace && checkpointBeforeSend,
        });
      }
      setComposerText("");
      await Promise.all([loadWorkspaceData(), loadSessionDetail(selectedSession.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStatusChange = async (status: ChatSessionStatus) => {
    if (!selectedSession || busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.call("chat.setStatus", {
        sessionId: selectedSession.id,
        status,
      });
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFork = async () => {
    if (!selectedSession || busy) return;
    setBusy(true);
    setError(null);
    try {
      const forked = await transport.call<ChatSessionRecord>("chat.fork", {
        sessionId: selectedSession.id,
        mode: "portable",
        upToSeq: null,
        title: null,
      });
      await loadWorkspaceData();
      setSelectedSessionId(forked.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateCheckpoint = async () => {
    if (!selectedSession || !isGitWorkspace || busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.call("chat.checkpointCreate", {
        sessionId: selectedSession.id,
        label: null,
      });
      await loadSessionDetail(selectedSession.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreCheckpoint = async (checkpointId: string, label: string) => {
    if (busy) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(`Restore worktree to checkpoint "${label}"? Unsaved git changes will be replaced.`)
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await transport.call("chat.checkpointRestore", { checkpointId });
      onCheckpointRestored?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddAccount = async () => {
    if (!newAcctLabel.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.call("account.add", {
        provider: selectedSession?.agentId ?? newAgentId,
        label: newAcctLabel.trim(),
        homeDir: null,
        isSystemDefault: false,
      });
      setNewAcctLabel("");
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePauseAccount = async (acct: AgentAccountRecord) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.call("account.pause", { id: acct.id, paused: !acct.paused });
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateArtifact = async () => {
    if (!newArtifactTitle.trim() || !newArtifactContent.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await transport.call<ArtifactRecord>("artifact.create", {
        workspaceId,
        sessionId: selectedSession?.id ?? null,
        title: newArtifactTitle.trim(),
        kind: newArtifactKind,
        content: newArtifactContent,
        expiresAtMs: null,
      });
      setNewArtifactTitle("");
      setNewArtifactContent("");
      await loadWorkspaceData();
      setSelectedArtifactId(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteArtifact = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.call("artifact.delete", { id });
      if (selectedArtifactId === id) setSelectedArtifactId(null);
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const providerAccounts = accounts.filter(
    (a) => a.provider === (selectedSession?.agentId ?? newAgentId)
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {error && (
        <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-200">
          {error}
        </div>
      )}

      <div className="flex min-h-0 flex-1 gap-3">
        {/* Left column: Agent Launcher & Chat Sessions */}
        <div className="flex w-64 shrink-0 flex-col overflow-hidden rounded-lg border border-harpia-border bg-[#0B0D11]">
          <div className="border-b border-harpia-border p-2.5">
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-harpia-muted">
              <span className="inline-flex items-center gap-1.5">
                <Bot className="h-3.5 w-3.5 text-[#D9531E]" />
                Agents ({catalog.length})
              </span>
            </div>
            <div className="flex flex-col gap-1.5">
              <select
                value={newAgentId}
                onChange={(e) => {
                  setNewAgentId(e.target.value);
                  setNewAccountId("");
                }}
                className="rounded-md border border-harpia-border bg-harpia-bg px-2 py-1 text-xs text-white"
              >
                {catalog.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.surface})
                  </option>
                ))}
              </select>
              {accounts.some((a) => a.provider === newAgentId) && (
                <select
                  value={newAccountId}
                  onChange={(e) => setNewAccountId(e.target.value)}
                  className="rounded-md border border-harpia-border bg-harpia-bg px-2 py-1 text-[11px] text-harpia-muted"
                >
                  <option value="">Default Account</option>
                  {accounts
                    .filter((a) => a.provider === newAgentId)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label} {a.paused ? "(paused)" : ""}
                      </option>
                    ))}
                </select>
              )}
              <div className="flex gap-1.5">
                <button
                  type="button"
                  disabled={busy || isSleeping}
                  onClick={() => void handleCreateSession()}
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-[#D9531E] px-2 py-1 text-xs font-medium text-white hover:bg-[#e35d28] disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New Chat
                </button>
                <button
                  type="button"
                  disabled={busy || isSleeping}
                  onClick={() => void handleLaunchPty()}
                  title="Launch agent directly in a workspace PTY"
                  className="inline-flex items-center gap-1 rounded-md border border-harpia-border bg-harpia-bg px-2 py-1 text-xs text-harpia-muted hover:text-white disabled:opacity-50"
                >
                  <Terminal className="h-3.5 w-3.5" />
                  PTY
                </button>
              </div>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-1.5">
            {sessions.length === 0 ? (
              <div className="p-3 text-center text-xs text-harpia-muted">
                No chat sessions yet. Start a Native Chat or launch in PTY.
              </div>
            ) : (
              sessions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  disabled={busy}
                  onClick={() => setSelectedSessionId(s.id)}
                  className={`mb-1 flex w-full flex-col rounded-md px-2.5 py-2 text-left text-xs disabled:opacity-60 ${
                    s.id === selectedSessionId
                      ? "border border-[#D9531E]/50 bg-[#D9531E]/15 text-white"
                      : "border border-transparent text-harpia-muted hover:bg-harpia-bg hover:text-white"
                  }`}
                >
                  <span className="truncate font-medium">{s.title}</span>
                  <span className="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
                    <span>{s.agentId}</span>
                    <span
                      className={
                        s.status === "streaming" || s.status === "waiting-approval"
                          ? "text-[#D9531E]"
                          : ""
                      }
                    >
                      {s.status} · ~{s.tokenEstimate} tok
                    </span>
                  </span>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Center column: Native Chat Transcript & Composer */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-harpia-border bg-[#0B0D11]">
          {selectedSession ? (
            <>
              <div className="flex items-center justify-between border-b border-harpia-border px-3 py-2 text-xs">
                <div className="flex items-center gap-2 truncate">
                  <Sparkles className="h-3.5 w-3.5 text-[#D9531E]" />
                  <span className="truncate font-medium text-white">{selectedSession.title}</span>
                  <span className="rounded bg-harpia-bg px-1.5 py-0.5 font-mono text-[10px] text-harpia-muted">
                    fence #{selectedSession.runtimeFence} · epoch {selectedSession.contextEpoch}
                  </span>
                  {(selectedSession.status === "streaming" ||
                    selectedSession.status === "waiting-approval") && (
                    <span className="inline-flex items-center gap-1 rounded bg-[#D9531E]/20 px-1.5 py-0.5 text-[10px] text-[#D9531E]">
                      <ShieldAlert className="h-3 w-3" />
                      Cleanup Hold Active
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <select
                    disabled={busy || isSleeping}
                    value={selectedSession.status}
                    onChange={(e) => void handleStatusChange(e.target.value as ChatSessionStatus)}
                    className="rounded border border-harpia-border bg-harpia-bg px-1.5 py-0.5 text-[11px] text-white disabled:opacity-50"
                  >
                    <option value="idle">idle</option>
                    <option value="streaming">streaming</option>
                    <option value="waiting-approval">waiting-approval</option>
                    <option value="sleeping">sleeping</option>
                  </select>
                  <button
                    type="button"
                    disabled={busy || isSleeping}
                    onClick={() => void handleFork()}
                    className="inline-flex items-center gap-1 rounded border border-harpia-border bg-harpia-bg px-2 py-0.5 text-[11px] text-harpia-muted hover:text-white disabled:opacity-50"
                  >
                    <GitBranch className="h-3 w-3" />
                    Fork
                  </button>
                </div>
              </div>

              <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
                {messages.length === 0 ? (
                  <div className="py-10 text-center text-xs text-harpia-muted">
                    Send a message to record turns in the durable SQLite Session Journal.
                  </div>
                ) : (
                  messages.map((m) => (
                    <div
                      key={m.id}
                      className={`rounded-lg border px-3 py-2 text-xs ${
                        m.role === "user"
                          ? "ml-8 border-[#D9531E]/30 bg-[#D9531E]/10 text-white"
                          : "mr-8 border-harpia-border bg-harpia-bg text-harpia-text"
                      }`}
                    >
                      <div className="mb-1 flex items-center justify-between text-[10px] text-harpia-muted">
                        <span className="font-mono uppercase">
                          #{m.seq} · {m.role}
                          {m.toolName ? ` (${m.toolName})` : ""}
                        </span>
                        <span>epoch {m.epoch}</span>
                      </div>
                      <pre className="whitespace-pre-wrap font-sans leading-relaxed">
                        {m.content}
                      </pre>
                    </div>
                  ))
                )}
              </div>

              {queue.length > 0 && (
                <div className="border-t border-harpia-border bg-harpia-bg/60 px-3 py-1.5 text-[11px] text-harpia-muted">
                  Queued follow-ups ({queue.length}): {queue.map((q) => q.content).join(" | ")}
                </div>
              )}

              <div className="border-t border-harpia-border p-2.5">
                <textarea
                  value={composerText}
                  onChange={(e) => setComposerText(e.target.value)}
                  rows={3}
                  placeholder="Write a prompt or follow-up..."
                  className="w-full resize-none rounded-md border border-harpia-border bg-harpia-bg p-2 text-xs text-white placeholder:text-harpia-muted focus:border-[#D9531E] focus:outline-none"
                />
                <div className="mt-2 flex items-center justify-between">
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-harpia-muted">
                    <input
                      type="checkbox"
                      disabled={!isGitWorkspace}
                      checked={checkpointBeforeSend}
                      onChange={(e) => setCheckpointBeforeSend(e.target.checked)}
                    />
                    Auto Git checkpoint before turn
                  </label>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      disabled={busy || isSleeping || !composerText.trim()}
                      onClick={() => void handleSendMessage(true)}
                      className="rounded-md border border-harpia-border bg-harpia-bg px-2.5 py-1 text-xs text-harpia-muted hover:text-white disabled:opacity-50"
                    >
                      Queue
                    </button>
                    <button
                      type="button"
                      disabled={busy || isSleeping || !composerText.trim()}
                      onClick={() => void handleSendMessage(false)}
                      className="inline-flex items-center gap-1 rounded-md bg-[#D9531E] px-3 py-1 text-xs font-medium text-white hover:bg-[#e35d28] disabled:opacity-50"
                    >
                      <Send className="h-3.5 w-3.5" />
                      Send
                    </button>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-xs text-harpia-muted">
              Select or create a chat session to begin.
            </div>
          )}
        </div>

        {/* Right column: Checkpoints, Multi-Account & Artifacts */}
        <div className="flex w-72 shrink-0 flex-col overflow-hidden rounded-lg border border-harpia-border bg-[#0B0D11]">
          <div className="flex border-b border-harpia-border p-1 text-[11px]">
            <button
              type="button"
              onClick={() => setSideTab("checkpoints")}
              className={`flex-1 rounded px-2 py-1 ${
                sideTab === "checkpoints"
                  ? "bg-[#D9531E]/20 text-white"
                  : "text-harpia-muted hover:text-white"
              }`}
            >
              <History className="mr-1 inline h-3 w-3" />
              Rewind
            </button>
            <button
              type="button"
              onClick={() => setSideTab("accounts")}
              className={`flex-1 rounded px-2 py-1 ${
                sideTab === "accounts"
                  ? "bg-[#D9531E]/20 text-white"
                  : "text-harpia-muted hover:text-white"
              }`}
            >
              <KeyRound className="mr-1 inline h-3 w-3" />
              Accounts
            </button>
            <button
              type="button"
              onClick={() => setSideTab("artifacts")}
              className={`flex-1 rounded px-2 py-1 ${
                sideTab === "artifacts"
                  ? "bg-[#D9531E]/20 text-white"
                  : "text-harpia-muted hover:text-white"
              }`}
            >
              <FileText className="mr-1 inline h-3 w-3" />
              Artifacts
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 text-xs">
            {sideTab === "checkpoints" && (
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={!selectedSession || !isGitWorkspace || busy || isSleeping}
                  onClick={() => void handleCreateCheckpoint()}
                  className="w-full rounded-md border border-harpia-border bg-harpia-bg px-2.5 py-1.5 text-xs text-white hover:border-[#D9531E]/60 disabled:opacity-50"
                >
                  + Capture Git Rewind Checkpoint
                </button>
                {checkpoints.length === 0 ? (
                  <p className="text-[11px] text-harpia-muted">No checkpoints for this session.</p>
                ) : (
                  checkpoints.map((c) => (
                    <div
                      key={c.id}
                      className="rounded-md border border-harpia-border bg-harpia-bg p-2"
                    >
                      <div className="font-medium text-white">{c.label}</div>
                      <div className="mt-0.5 font-mono text-[10px] text-harpia-muted">
                        turn #{c.messageSeq} · {c.diffBytes}B patch
                      </div>
                      <button
                        type="button"
                        disabled={busy || isSleeping}
                        onClick={() => void handleRestoreCheckpoint(c.id, c.label)}
                        className="mt-1.5 inline-flex items-center gap-1 rounded bg-[#D9531E]/20 px-2 py-0.5 text-[10px] text-[#D9531E] hover:bg-[#D9531E]/30 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Restore Worktree
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {sideTab === "accounts" && (
              <div className="space-y-2">
                <div className="flex gap-1.5">
                  <input
                    value={newAcctLabel}
                    onChange={(e) => setNewAcctLabel(e.target.value)}
                    placeholder={`Add ${selectedSession?.agentId ?? newAgentId} account...`}
                    className="min-w-0 flex-1 rounded border border-harpia-border bg-harpia-bg px-2 py-1 text-xs text-white"
                  />
                  <button
                    type="button"
                    disabled={busy || !newAcctLabel.trim()}
                    onClick={() => void handleAddAccount()}
                    className="rounded bg-[#D9531E] px-2 py-1 text-xs text-white disabled:opacity-50"
                  >
                    Add
                  </button>
                </div>
                {providerAccounts.length === 0 ? (
                  <p className="text-[11px] text-harpia-muted">
                    No isolated accounts for {selectedSession?.agentId ?? newAgentId}.
                  </p>
                ) : (
                  providerAccounts.map((a) => (
                    <div
                      key={a.id}
                      className="flex items-center justify-between rounded-md border border-harpia-border bg-harpia-bg p-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-white">
                          #{a.priority + 1} {a.label}
                        </div>
                        <div className="truncate font-mono text-[10px] text-harpia-muted">
                          {a.paused ? "paused" : "ready"}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleTogglePauseAccount(a)}
                        className="rounded border border-harpia-border p-1 text-harpia-muted hover:text-white"
                        title={a.paused ? "Resume account" : "Pause account"}
                      >
                        {a.paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

            {sideTab === "artifacts" && (
              <div className="space-y-2">
                <input
                  value={newArtifactTitle}
                  onChange={(e) => setNewArtifactTitle(e.target.value)}
                  placeholder="Artifact title..."
                  className="w-full rounded border border-harpia-border bg-harpia-bg px-2 py-1 text-xs text-white"
                />
                <div className="flex gap-1.5">
                  <select
                    value={newArtifactKind}
                    onChange={(e) => setNewArtifactKind(e.target.value as ArtifactKind)}
                    className="rounded border border-harpia-border bg-harpia-bg px-2 py-1 text-[11px] text-white"
                  >
                    <option value="markdown">Markdown</option>
                    <option value="html">HTML (sandboxed)</option>
                  </select>
                  <button
                    type="button"
                    disabled={
                      busy || isSleeping || !newArtifactTitle.trim() || !newArtifactContent.trim()
                    }
                    onClick={() => void handleCreateArtifact()}
                    className="flex-1 rounded bg-[#D9531E] px-2 py-1 text-xs text-white disabled:opacity-50"
                  >
                    Save Artifact
                  </button>
                </div>
                <textarea
                  value={newArtifactContent}
                  onChange={(e) => setNewArtifactContent(e.target.value)}
                  rows={3}
                  placeholder="Markdown or HTML content..."
                  className="w-full resize-none rounded border border-harpia-border bg-harpia-bg p-1.5 font-mono text-[11px] text-white"
                />
                {artifacts.map((art) => (
                  <div
                    key={art.id}
                    className="rounded-md border border-harpia-border bg-harpia-bg p-2"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedArtifactId((prev) => (prev === art.id ? null : art.id))
                        }
                        className="truncate text-left font-medium text-white hover:text-[#D9531E]"
                      >
                        {art.title} ({art.kind})
                      </button>
                      <button
                        type="button"
                        disabled={busy || isSleeping}
                        onClick={() => void handleDeleteArtifact(art.id)}
                        className="text-harpia-muted hover:text-red-400 disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                    {selectedArtifact?.id === art.id &&
                      (art.kind === "html" ? (
                        <iframe
                          title={art.title}
                          sandbox=""
                          srcDoc={buildSafeHtmlSrcDoc(art.content)}
                          className="mt-2 h-40 w-full rounded border border-harpia-border bg-white"
                        />
                      ) : (
                        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-[#0B0D11] p-2 text-[11px] text-harpia-text">
                          {art.content}
                        </pre>
                      ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
