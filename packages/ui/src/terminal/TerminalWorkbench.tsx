import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import {
  Columns2,
  Maximize2,
  Minimize2,
  Palette,
  Play,
  Plus,
  Radio,
  Rows2,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import type {
  HarpiaTransport,
  ListeningPortInfo,
  ReadTerminalResult,
  TerminalSessionInfo,
} from "@harpia/protocol";
import { StableCellFitAddon } from "./StableCellFitAddon";
import {
  closePane,
  collectLeafIds,
  createLeaf,
  splitPane,
  type PaneNode,
  type SplitDirection,
} from "./splitTree";

export interface TerminalWorkbenchProps {
  transport: HarpiaTransport;
  workspaceId: string;
  workspacePath: string;
}

const HARPIA_XTERM_THEME = {
  background: "#0B0D11",
  foreground: "#E5E7EB",
  cursor: "#D9531E",
  cursorAccent: "#0B0D11",
  selectionBackground: "rgba(217, 83, 30, 0.32)",
  black: "#0F1115",
  red: "#F87171",
  green: "#34D399",
  yellow: "#FBBF24",
  blue: "#60A5FA",
  magenta: "#C084FC",
  cyan: "#22D3EE",
  white: "#E5E7EB",
};

const QUICK_COMMANDS = [
  { label: "git status", cmd: "git status\n" },
  { label: "ls -la", cmd: "ls -la\n" },
  { label: "clear", cmd: "clear\n" },
];

let splitCounter = 0;
function nextSplitId(): string {
  splitCounter += 1;
  return `split-${splitCounter}`;
}

interface SingleTerminalPaneProps {
  transport: HarpiaTransport;
  session: TerminalSessionInfo;
  focused: boolean;
  accentColor: string;
  onFocus: () => void;
  onSplit: (dir: SplitDirection) => void;
  onClose: () => void;
}

function SingleTerminalPane({
  transport,
  session,
  focused,
  accentColor,
  onFocus,
  onSplit,
  onClose,
}: SingleTerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const lastOffsetRef = useRef<number>(0);
  const lastDimsRef = useRef<{ cols: number; rows: number } | null>(null);

  useEffect(() => {
    if (focused) {
      termRef.current?.focus();
    }
  }, [focused]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: 13,
      lineHeight: 1.25,
      theme: HARPIA_XTERM_THEME,
      scrollback: 5000,
    });
    const fitAddon = new StableCellFitAddon();
    const webLinks = new WebLinksAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinks);
    term.loadAddon(searchAddon);
    term.attachCustomKeyEventHandler((event) => {
      if (event.ctrlKey && event.key === "Tab") {
        return false;
      }
      return true;
    });
    term.open(host);
    termRef.current = term;

    const syncSize = () => {
      const dims = fitAddon.proposeDimensions();
      if (!dims) return;
      const prev = lastDimsRef.current;
      if (prev && prev.cols === dims.cols && prev.rows === dims.rows) {
        return;
      }
      lastDimsRef.current = dims;
      fitAddon.fit();
      void transport
        .call("terminal.resize", {
          id: session.id,
          cols: dims.cols,
          rows: dims.rows,
        })
        .catch(() => {});
    };

    const raf = requestAnimationFrame(syncSize);
    const resizeObserver = new ResizeObserver(() => {
      syncSize();
    });
    resizeObserver.observe(host);

    const dataSub = term.onData((chunk) => {
      void transport
        .call("terminal.write", {
          id: session.id,
          data: chunk,
          expectedFgPgid: null,
        })
        .catch(() => {});
    });

    let cancelled = false;
    let timerId: number | null = null;
    lastOffsetRef.current = 0;
    lastDimsRef.current = null;

    // Sequential self-rescheduling byte-offset cursor poll: zero overlapping requests and
    // zero UTF-8 vs UTF-16 slicing corruption.
    const pollOutput = async () => {
      if (cancelled) return;
      try {
        const res = await transport.call<ReadTerminalResult>("terminal.read", {
          id: session.id,
          offsetBytes: lastOffsetRef.current,
          maxBytes: 65536,
          stripAnsi: false,
        });
        if (cancelled) return;
        if (res.content.length > 0) {
          term.write(res.content);
        }
        lastOffsetRef.current = res.nextOffsetBytes;
      } catch {
        // Session may have been closed concurrently.
      } finally {
        if (!cancelled) {
          timerId = window.setTimeout(() => {
            void pollOutput();
          }, 100);
        }
      }
    };

    void pollOutput();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      if (timerId !== null) window.clearTimeout(timerId);
      resizeObserver.disconnect();
      dataSub.dispose();
      termRef.current = null;
      term.dispose();
    };
  }, [session.id, transport]);

  return (
    <div
      onMouseDown={onFocus}
      style={focused ? { borderColor: `${accentColor}99` } : undefined}
      className={`flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-lg border bg-[#0B0D11] ${
        focused ? "" : "border-harpia-border"
      }`}
    >
      <div className="flex items-center justify-between border-b border-harpia-border bg-[#12151b] px-2.5 py-1 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <TerminalIcon className="h-3 w-3 shrink-0" style={{ color: accentColor }} />
          <span className="truncate font-medium text-white">{session.title}</span>
          <span className="text-harpia-muted">#{session.ptyId}</span>
          {session.fgProcess && (
            <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-harpia-muted">
              {session.fgProcess}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSplit("horizontal");
            }}
            title="Split right"
            className="rounded p-1 text-harpia-muted hover:bg-white/5 hover:text-white"
          >
            <Columns2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSplit("vertical");
            }}
            title="Split down"
            className="rounded p-1 text-harpia-muted hover:bg-white/5 hover:text-white"
          >
            <Rows2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            title="Close terminal"
            className="rounded p-1 text-harpia-muted hover:bg-red-500/15 hover:text-red-300"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>
      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden p-1.5" />
    </div>
  );
}

export function TerminalWorkbench({
  transport,
  workspaceId,
  workspacePath,
}: TerminalWorkbenchProps) {
  const [sessions, setSessions] = useState<Record<string, TerminalSessionInfo>>({});
  const [tree, setTree] = useState<PaneNode | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [ports, setPorts] = useState<ListeningPortInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [floating, setFloating] = useState(false);
  const [tabColorById, setTabColorById] = useState<Record<string, string>>({});
  const mutationEpochRef = useRef<number>(0);
  const inFlightMutationsRef = useRef<number>(0);

  const TAB_COLORS = ["#D9531E", "#10B981", "#38BDF8", "#A855F7", "#F59E0B"];

  // Ctrl+Tab / Ctrl+Shift+Tab switcher across all open terminal panes + Escape to dock floating panel
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (floating && event.key === "Escape") {
        event.preventDefault();
        setFloating(false);
        return;
      }
      if (event.ctrlKey && event.key === "Tab") {
        const leaves = collectLeafIds(tree);
        if (leaves.length < 2) return;
        event.preventDefault();
        const currIdx = focusedId ? leaves.indexOf(focusedId) : 0;
        const delta = event.shiftKey ? -1 : 1;
        const nextIdx = (currIdx + delta + leaves.length) % leaves.length;
        const nextId = leaves[nextIdx];
        if (nextId) setFocusedId(nextId);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [tree, focusedId, floating]);

  const cycleTabColor = (id: string) => {
    setTabColorById((prev) => {
      const curr = prev[id];
      const nextIdx = curr ? (TAB_COLORS.indexOf(curr) + 1) % TAB_COLORS.length : 0;
      return { ...prev, [id]: TAB_COLORS[nextIdx] ?? "#D9531E" };
    });
  };

  // Pure synchronization of focusedId whenever `tree` changes (never call setState inside updaters).
  useEffect(() => {
    const leaves = collectLeafIds(tree);
    setFocusedId((curr) => (curr && leaves.includes(curr) ? curr : (leaves[0] ?? null)));
  }, [tree]);

  const spawnTerminal = useCallback(
    async (splitFromId: string | null, direction: SplitDirection = "horizontal") => {
      inFlightMutationsRef.current += 1;
      mutationEpochRef.current += 1;
      setError(null);
      try {
        const created = await transport.call<TerminalSessionInfo>("terminal.create", {
          workspaceId,
          cwd: workspacePath,
          shell: null,
          args: null,
          title: null,
          cols: 100,
          rows: 28,
          injectShellIntegration: true,
        });
        setSessions((prev) => ({ ...prev, [created.id]: created }));
        setTree((prev) => splitPane(prev, splitFromId, direction, created.id, nextSplitId()));
        setFocusedId(created.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        mutationEpochRef.current += 1;
      }
    },
    [transport, workspaceId, workspacePath]
  );

  const handleClosePane = useCallback(
    async (terminalId: string) => {
      inFlightMutationsRef.current += 1;
      mutationEpochRef.current += 1;
      try {
        await transport.call("terminal.kill", { id: terminalId });
      } catch {
        // Ignore already-exited terminal.
      } finally {
        setTree((prev) => closePane(prev, terminalId));
        setSessions((prev) => {
          const next = { ...prev };
          delete next[terminalId];
          return next;
        });
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
        mutationEpochRef.current += 1;
      }
    },
    [transport]
  );

  const sendQuickCommand = useCallback(
    async (cmd: string) => {
      const targetId = focusedId ?? collectLeafIds(tree)[0];
      if (!targetId) return;
      try {
        await transport.call("terminal.write", {
          id: targetId,
          data: cmd,
          expectedFgPgid: null,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [focusedId, tree, transport]
  );

  useEffect(() => {
    let active = true;
    let timerId: number | null = null;

    const syncWorkspaceTerminals = async () => {
      const epochAtStart = mutationEpochRef.current;
      if (inFlightMutationsRef.current > 0) {
        if (active) {
          timerId = window.setTimeout(() => {
            void syncWorkspaceTerminals();
          }, 1000);
        }
        return;
      }
      try {
        const [termsRes, portsRes] = await Promise.allSettled([
          transport.call<TerminalSessionInfo[]>("terminal.list", null),
          transport.call<ListeningPortInfo[]>("terminal.ports", null),
        ]);
        if (
          !active ||
          inFlightMutationsRef.current > 0 ||
          epochAtStart !== mutationEpochRef.current
        ) {
          return;
        }
        if (portsRes.status === "fulfilled") {
          setPorts(portsRes.value.filter((p) => p.workspaceId === workspaceId));
        }
        if (termsRes.status !== "fulfilled") return;

        const wsTerms = termsRes.value.filter((t) => t.workspaceId === workspaceId && t.alive);
        const map: Record<string, TerminalSessionInfo> = {};
        for (const t of wsTerms) map[t.id] = t;
        setSessions(map);
        setTree((prev) => {
          if (wsTerms.length === 0) {
            return null;
          }
          let next: PaneNode | null = prev;
          for (const id of collectLeafIds(next)) {
            if (!map[id]) {
              next = closePane(next, id);
            }
          }
          const existing = new Set(collectLeafIds(next));
          for (const t of wsTerms) {
            if (!existing.has(t.id)) {
              next = next
                ? splitPane(next, null, "horizontal", t.id, nextSplitId())
                : createLeaf(t.id);
            }
          }
          return next;
        });
      } catch {
        // Ignore transient poll errors.
      } finally {
        if (active) {
          timerId = window.setTimeout(() => {
            void syncWorkspaceTerminals();
          }, 3000);
        }
      }
    };

    void syncWorkspaceTerminals();
    return () => {
      active = false;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [transport, workspaceId]);

  const renderNode = (node: PaneNode): React.ReactNode => {
    if (node.type === "leaf") {
      const sess = sessions[node.terminalId];
      if (!sess) return null;
      return (
        <SingleTerminalPane
          key={node.terminalId}
          transport={transport}
          session={sess}
          focused={focusedId === node.terminalId}
          accentColor={tabColorById[node.terminalId] ?? "#D9531E"}
          onFocus={() => setFocusedId(node.terminalId)}
          onSplit={(dir) => void spawnTerminal(node.terminalId, dir)}
          onClose={() => void handleClosePane(node.terminalId)}
        />
      );
    }
    return (
      <div
        key={node.id}
        className={`flex h-full min-h-0 flex-1 gap-2 ${
          node.direction === "horizontal" ? "flex-row" : "flex-col"
        }`}
      >
        <div className="flex min-h-0 min-w-0 flex-1">{renderNode(node.first)}</div>
        <div className="flex min-h-0 min-w-0 flex-1">{renderNode(node.second)}</div>
      </div>
    );
  };

  return (
    <>
      {floating ? (
        <div
          aria-hidden="true"
          onClick={() => setFloating(false)}
          className="fixed inset-0 z-[44] bg-black/60"
        />
      ) : null}
      <section
        className={`flex flex-col rounded-xl border border-harpia-border bg-harpia-surface p-3 ${
          floating ? "fixed inset-6 z-[45] shadow-2xl" : "h-[380px]"
        }`}
      >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <TerminalIcon
            className="h-4 w-4"
            style={{ color: (focusedId && tabColorById[focusedId]) || "#D9531E" }}
          />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-harpia-muted">
            Native PTY Workbench
          </h2>
          {ports.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
              <Radio className="h-3 w-3" />
              Ports: {ports.map((p) => p.port).join(", ")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {focusedId ? (
            <button
              type="button"
              aria-label="Cycle terminal tab accent color"
              title="Cycle tab color"
              onClick={() => cycleTabColor(focusedId)}
              className="rounded-md border border-harpia-border bg-harpia-bg p-1 text-harpia-muted hover:text-white"
            >
              <Palette className="h-3 w-3" />
            </button>
          ) : null}
          <button
            type="button"
            aria-label={floating ? "Dock terminal panel" : "Float terminal panel"}
            title={floating ? "Dock panel" : "Float panel"}
            onClick={() => setFloating((prev) => !prev)}
            className="rounded-md border border-harpia-border bg-harpia-bg p-1 text-harpia-muted hover:text-white"
          >
            {floating ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </button>
          {tree &&
            QUICK_COMMANDS.map((qc) => (
              <button
                key={qc.label}
                type="button"
                onClick={() => void sendQuickCommand(qc.cmd)}
                className="inline-flex items-center gap-1 rounded-md border border-harpia-border bg-harpia-bg px-2 py-1 text-[11px] text-harpia-muted hover:text-white"
              >
                <Play className="h-2.5 w-2.5" />
                {qc.label}
              </button>
            ))}
          <button
            type="button"
            onClick={() => void spawnTerminal(focusedId, "horizontal")}
            className="inline-flex items-center gap-1 rounded-md bg-[#D9531E] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#e5612c]"
          >
            <Plus className="h-3 w-3" />
            New Terminal
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-2 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200">
          {error}
        </div>
      )}

      {tree ? (
        <div className="flex min-h-0 flex-1">{renderNode(tree)}</div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-harpia-border bg-[#0B0D11] text-center">
          <TerminalIcon className="mb-2 h-6 w-6 text-harpia-muted" />
          <p className="text-xs text-harpia-muted">
            No active terminals in this workspace yet.
          </p>
          <button
            type="button"
            onClick={() => void spawnTerminal(null)}
            className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#e5612c]"
          >
            <Plus className="h-3.5 w-3.5" />
            Launch Native Shell
          </button>
        </div>
      )}
      </section>
    </>
  );
}
