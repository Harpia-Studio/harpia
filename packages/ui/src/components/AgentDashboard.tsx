import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Clock,
  Cpu,
  MessageSquare,
  RefreshCw,
  Search,
  ShieldAlert,
} from "lucide-react";
import type {
  BotProfile,
  ChatSessionRecord,
  DecisionGate,
  HarpiaTransport,
  OrchestrationRun,
  WorkspaceRecord,
} from "@harpia/protocol";

export interface AgentDashboardProps {
  transport: HarpiaTransport;
  workspaces: WorkspaceRecord[];
  onRevealWorkspace: (workspaceId: string) => void;
}

type BucketKey = "needs_you" | "working" | "done" | "idle";

interface DashboardCard {
  id: string;
  bucket: BucketKey;
  kind: "gate" | "chat" | "run" | "bot";
  title: string;
  subtitle: string;
  workspaceId?: string;
  badge: string;
  gate?: DecisionGate;
}

const BUCKETS: { key: BucketKey; title: string; accent: string; icon: typeof Cpu }[] = [
  { key: "needs_you", title: "Needs You", accent: "text-amber-300", icon: ShieldAlert },
  { key: "working", title: "Working", accent: "text-harpia-accent", icon: Cpu },
  { key: "done", title: "Done", accent: "text-emerald-400", icon: CheckCircle2 },
  { key: "idle", title: "Idle", accent: "text-harpia-muted", icon: Clock },
];

export function AgentDashboard({
  transport,
  workspaces,
  onRevealWorkspace,
}: AgentDashboardProps) {
  const [chats, setChats] = useState<ChatSessionRecord[]>([]);
  const [runs, setRuns] = useState<OrchestrationRun[]>([]);
  const [gates, setGates] = useState<DecisionGate[]>([]);
  const [bots, setBots] = useState<BotProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>("all");
  const [resolvingGateIds, setResolvingGateIds] = useState<Set<string>>(() => new Set());
  const loadSeqRef = useRef(0);

  useEffect(() => {
    if (workspaceFilter !== "all" && !workspaces.some((w) => w.id === workspaceFilter)) {
      setWorkspaceFilter("all");
    }
  }, [workspaces, workspaceFilter]);

  const workspaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of workspaces) map.set(w.id, w.name);
    return map;
  }, [workspaces]);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [chatList, runList, botList] = await Promise.all([
        transport.call<ChatSessionRecord[]>("chat.list", { workspaceId: null }),
        transport.call<OrchestrationRun[]>("orchestration.run.list", null),
        transport.call<BotProfile[]>("bot.list", null),
      ]);
      const gateResults = await Promise.allSettled(
        runList.map((run) =>
          transport.call<DecisionGate[]>("orchestration.gate.list", { runId: run.id })
        )
      );
      if (seq !== loadSeqRef.current) return;
      const allGates: DecisionGate[] = [];
      const gateErrors: string[] = [];
      for (const res of gateResults) {
        if (res.status === "fulfilled") {
          allGates.push(...res.value);
        } else {
          gateErrors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
        }
      }
      setChats(chatList);
      setRuns(runList);
      setGates(allGates);
      setBots(botList);
      if (gateErrors.length > 0) {
        setError(`Some decision gates could not be loaded: ${gateErrors[0]}`);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [transport]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const resolveGate = async (gateId: string, resolution: "retry" | "skip" | "abort-run") => {
    setResolvingGateIds((prev) => new Set(prev).add(gateId));
    setError(null);
    try {
      await transport.call("orchestration.gate.resolve", {
        gateId,
        resolution,
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingGateIds((prev) => {
        const next = new Set(prev);
        next.delete(gateId);
        return next;
      });
    }
  };

  const cards = useMemo<DashboardCard[]>(() => {
    const list: DashboardCard[] = [];
    const runWorkspaceById = new Map(runs.map((r) => [r.id, r.workspaceId]));

    for (const gate of gates) {
      if (gate.status !== "pending") continue;
      list.push({
        id: `gate:${gate.id}`,
        bucket: "needs_you",
        kind: "gate",
        title: `Decision Gate: ${gate.taskId ?? gate.runId.slice(0, 8)}`,
        subtitle: gate.question,
        workspaceId: runWorkspaceById.get(gate.runId),
        badge: "Gate Open",
        gate,
      });
    }

    for (const run of runs) {
      let bucket: BucketKey = "idle";
      if (run.phase === "failed") bucket = "needs_you";
      else if (
        run.phase === "decomposing" ||
        run.phase === "dispatching" ||
        run.phase === "monitoring" ||
        run.phase === "merging"
      ) {
        bucket = "working";
      } else if (run.phase === "done") {
        bucket = "done";
      }

      list.push({
        id: `run:${run.id}`,
        bucket,
        kind: "run",
        title: run.objective,
        subtitle: `Run ${run.id.slice(0, 8)} (${run.phase})`,
        workspaceId: run.workspaceId,
        badge: `Run: ${run.phase}`,
      });
    }

    for (const chat of chats) {
      let bucket: BucketKey = "idle";
      if (chat.status === "waiting-approval") bucket = "needs_you";
      else if (chat.status === "streaming") bucket = "working";
      else if (chat.status === "archived") bucket = "done";

      list.push({
        id: `chat:${chat.id}`,
        bucket,
        kind: "chat",
        title: chat.title || `${chat.agentId} session`,
        subtitle: `${workspaceNameById.get(chat.workspaceId) ?? chat.workspaceId} / ${chat.agentId}`,
        workspaceId: chat.workspaceId,
        badge: chat.agentId,
      });
    }

    for (const bot of bots) {
      list.push({
        id: `bot:${bot.id}`,
        bucket: "idle",
        kind: "bot",
        title: bot.name,
        subtitle: `${bot.defaultAgentId} (${bot.homePath})`,
        badge: "Bot",
      });
    }

    const q = filterText.trim().toLowerCase();
    return list.filter((card) => {
      if (workspaceFilter !== "all" && card.workspaceId !== workspaceFilter) {
        return false;
      }
      if (!q) return true;
      return (
        card.title.toLowerCase().includes(q) ||
        card.subtitle.toLowerCase().includes(q) ||
        card.badge.toLowerCase().includes(q)
      );
    });
  }, [gates, runs, chats, bots, workspaceNameById, filterText, workspaceFilter]);

  return (
    <div className="flex h-full flex-col gap-4">
      {/* Header & Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-harpia-border bg-harpia-surface px-4 py-3">
        <div>
          <h1 className="text-sm font-semibold text-harpia-text">Agent Dashboard</h1>
          <p className="text-xs text-harpia-muted">
            Live status across agent sessions, orchestration runs, decision gates, and bots.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-bg px-2.5 py-1.5">
            <Search className="h-3.5 w-3.5 text-harpia-muted" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter sessions, runs, gates..."
              aria-label="Filter dashboard cards"
              className="w-44 bg-transparent text-xs text-harpia-text placeholder:text-harpia-muted focus:outline-none"
            />
          </div>

          <select
            value={workspaceFilter}
            onChange={(e) => setWorkspaceFilter(e.target.value)}
            aria-label="Filter by workspace"
            className="rounded-md border border-harpia-border bg-harpia-bg px-2.5 py-1.5 text-xs text-harpia-text"
          >
            <option value="all">All Workspaces</option>
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-3 py-1.5 text-xs font-medium text-harpia-text hover:border-harpia-accent/60 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin motion-reduce:animate-none" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {error ? (
        <div className="flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-red-400" />
          <span>{error}</span>
        </div>
      ) : null}

      {/* 4-Bucket Kanban */}
      <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {BUCKETS.map((bucket) => {
          const Icon = bucket.icon;
          const bucketCards = cards.filter((c) => c.bucket === bucket.key);
          return (
            <section
              key={bucket.key}
              className="flex min-h-[260px] flex-col rounded-xl border border-harpia-border bg-harpia-surface"
            >
              <header className="flex items-center justify-between border-b border-harpia-border px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-harpia-text">
                  <Icon className={`h-3.5 w-3.5 ${bucket.accent}`} />
                  <span>{bucket.title}</span>
                </div>
                <span className="harpia-tabular rounded-full bg-harpia-bg px-2 py-0.5 text-[11px] font-medium text-harpia-muted">
                  {bucketCards.length}
                </span>
              </header>

              <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
                {loading && bucketCards.length === 0 ? (
                  <div className="py-8 text-center text-xs text-harpia-muted">Loading...</div>
                ) : bucketCards.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-harpia-border px-3 py-6 text-center text-xs text-harpia-muted">
                    Nothing in {bucket.title}.
                  </div>
                ) : (
                  bucketCards.map((card) => (
                    <article
                      key={card.id}
                      className="rounded-lg border border-harpia-border bg-harpia-bg p-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {card.kind === "bot" ? (
                            <Bot className="h-3.5 w-3.5 shrink-0 text-harpia-accent" />
                          ) : card.kind === "gate" ? (
                            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                          ) : (
                            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-harpia-muted" />
                          )}
                          <h2 className="truncate text-xs font-semibold text-harpia-text">
                            {card.title}
                          </h2>
                        </div>
                        <span className="shrink-0 rounded bg-harpia-elevated px-1.5 py-0.5 font-mono text-[10px] text-harpia-muted">
                          {card.badge}
                        </span>
                      </div>

                      <p className="mt-1.5 line-clamp-2 text-[11px] text-harpia-muted">
                        {card.subtitle}
                      </p>

                      {card.gate ? (
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            disabled={resolvingGateIds.has(card.gate.id)}
                            onClick={() => void resolveGate(card.gate!.id, "retry")}
                            className="rounded bg-harpia-accent px-2 py-1 text-[11px] font-medium text-white hover:bg-harpia-accent-hover disabled:opacity-50"
                          >
                            Retry
                          </button>
                          <button
                            type="button"
                            disabled={resolvingGateIds.has(card.gate.id)}
                            onClick={() => void resolveGate(card.gate!.id, "skip")}
                            className="rounded border border-harpia-border bg-harpia-elevated px-2 py-1 text-[11px] text-harpia-text hover:border-harpia-accent/60 disabled:opacity-50"
                          >
                            Skip
                          </button>
                          <button
                            type="button"
                            disabled={resolvingGateIds.has(card.gate.id)}
                            onClick={() => void resolveGate(card.gate!.id, "abort-run")}
                            className="rounded border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] text-red-200 hover:bg-red-500/20 disabled:opacity-50"
                          >
                            Abort
                          </button>
                        </div>
                      ) : card.workspaceId ? (
                        <div className="mt-2.5 flex justify-end">
                          <button
                            type="button"
                            onClick={() => onRevealWorkspace(card.workspaceId!)}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-harpia-accent hover:text-harpia-accent-hover"
                          >
                            Reveal in workspace
                            <ArrowUpRight className="h-3 w-3" />
                          </button>
                        </div>
                      ) : null}
                    </article>
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
