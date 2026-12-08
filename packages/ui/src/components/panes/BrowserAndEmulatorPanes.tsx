import React, { useCallback, useEffect, useState } from "react";
import {
  Globe,
  Monitor,
  Plus,
  RefreshCw,
  RotateCw,
  Smartphone,
  Tablet,
  Trash2,
} from "lucide-react";
import type {
  BrowserSessionInfo,
  ChromiumBinaryInfo,
  EmulatorLeaseRecord,
  HarpiaTransport,
} from "@harpia/protocol";
import { Select, toast } from "../ui";

export function BrowserPane({
  transport,
  workspaceId,
}: {
  transport: HarpiaTransport;
  workspaceId: string;
}) {
  const [sessions, setSessions] = useState<BrowserSessionInfo[]>([]);
  const [binaries, setBinaries] = useState<ChromiumBinaryInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState("http://127.0.0.1:4173");
  const [viewport, setViewport] = useState<"desktop" | "tablet" | "mobile">("desktop");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [sess, bins] = await Promise.all([
        transport.call<BrowserSessionInfo[]>("browser.session.list", null),
        transport.call<ChromiumBinaryInfo[]>("browser.binaries", null),
      ]);
      setSessions(sess);
      setBinaries(bins);
      if (!activeId && sess[0]) {
        setActiveId(sess[0].id);
        setUrlInput(sess[0].currentUrl);
      }
    } catch (err) {
      toast.error("Browser load failed", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [activeId, transport]);

  useEffect(() => {
    void load();
  }, [load]);

  const createSession = async () => {
    setBusy(true);
    try {
      const created = await transport.call<BrowserSessionInfo>("browser.session.create", {
        workspaceId,
        profileKind: "ephemeral",
        initialUrl: urlInput.trim() || "http://127.0.0.1:4173",
      });
      setActiveId(created.id);
      toast.success("CDP Browser session created", created.id);
      await load();
    } catch (err) {
      toast.error("Session creation failed", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const navigate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeId || !urlInput.trim()) return;
    setBusy(true);
    try {
      await transport.call("browser.session.navigate", {
        sessionId: activeId,
        url: urlInput.trim(),
      });
      toast.info("Navigated", urlInput.trim());
      await load();
    } catch (err) {
      toast.error("Navigation blocked", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const closeSession = async (id: string) => {
    try {
      await transport.call("browser.session.close", { sessionId: id });
      if (activeId === id) setActiveId(null);
      await load();
    } catch (err) {
      toast.error("Close failed", err instanceof Error ? err.message : String(err));
    }
  };

  const active = sessions.find((s) => s.id === activeId) ?? null;

  return (
    <div className="flex h-full flex-col gap-3 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-2">
        <form onSubmit={(e) => void navigate(e)} className="flex min-w-[220px] flex-1 gap-1.5">
          <div className="flex flex-1 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1">
            <Globe className="h-3.5 w-3.5 text-[var(--color-harpia-accent)]" />
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://example.com or http://127.0.0.1:3000"
              className="w-full bg-transparent font-mono text-xs focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={busy || !activeId}
            className="rounded-md bg-[var(--color-harpia-accent)] px-3 py-1 font-medium text-white hover:bg-[var(--color-harpia-accent-hover)] disabled:opacity-40"
          >
            Go
          </button>
        </form>

        <div className="flex items-center gap-1">
          {(
            [
              ["desktop", Monitor],
              ["tablet", Tablet],
              ["mobile", Smartphone],
            ] as const
          ).map(([id, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setViewport(id)}
              className={`rounded p-1.5 ${
                viewport === id
                  ? "bg-[var(--tab-active)] text-[var(--color-harpia-accent)]"
                  : "text-[var(--muted-foreground)] hover:bg-[var(--muted)]"
              }`}
              title={`${id} viewport`}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => void createSession()}
          disabled={busy}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2.5 py-1 hover:bg-[var(--muted)]"
        >
          <Plus className="h-3.5 w-3.5" />
          New Session
        </button>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[240px_1fr]">
        <div className="flex flex-col gap-2 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-2.5">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase text-[var(--muted-foreground)]">
            <span>CDP Sessions ({sessions.length})</span>
            <button type="button" onClick={() => void load()} className="hover:text-[var(--foreground)]">
              <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
            </button>
          </div>
          {sessions.length === 0 ? (
            <p className="text-[var(--muted-foreground)]">Click New Session to open an isolated browser.</p>
          ) : (
            sessions.map((s) => (
              <div
                key={s.id}
                onClick={() => {
                  setActiveId(s.id);
                  setUrlInput(s.currentUrl);
                }}
                className={`flex cursor-pointer items-center justify-between gap-2 rounded-md border p-2 ${
                  activeId === s.id
                    ? "border-[var(--color-harpia-accent)] bg-[var(--color-harpia-accent)]/10"
                    : "border-[var(--border)] bg-[var(--background)]"
                }`}
              >
                <div className="min-w-0">
                  <div className="truncate font-mono text-[11px]">{s.currentUrl}</div>
                  <div className="text-[10px] text-[var(--muted-foreground)]">{s.profileKind}</div>
                </div>
                <button
                  type="button"
                  aria-label="Close session"
                  onClick={(e) => {
                    e.stopPropagation();
                    void closeSession(s.id);
                  }}
                  className="rounded p-1 text-[var(--muted-foreground)] hover:text-red-400"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))
          )}
          <div className="mt-auto border-t border-[var(--border)] pt-2 text-[10px] text-[var(--muted-foreground)]">
            Detected Chromium binaries: {binaries.length}
          </div>
        </div>

        <div className="flex flex-col items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--app-canvas)] p-4">
          {active ? (
            <div
              className={`flex h-full flex-col overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--card)] ${
                viewport === "mobile"
                  ? "w-[390px]"
                  : viewport === "tablet"
                    ? "w-[768px] max-w-full"
                    : "w-full"
              }`}
            >
              <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--tab-bar)] px-3 py-1.5 font-mono text-[11px]">
                <span className="truncate">{active.currentUrl}</span>
                <span className="text-[10px] text-emerald-400">CDP Guarded</span>
              </div>
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[var(--muted-foreground)]">
                <Globe className="h-8 w-8 text-[var(--color-harpia-accent)]/70" />
                <div className="font-medium text-[var(--foreground)]">
                  Isolated Browser Session Ready
                </div>
                <div className="font-mono text-[11px]">{active.cdpWsUrl}</div>
              </div>
            </div>
          ) : (
            <div className="text-center text-[var(--muted-foreground)]">
              Create or select a CDP browser session to inspect and drive web pages.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function EmulatorPane({
  transport,
  workspaceId,
}: {
  transport: HarpiaTransport;
  workspaceId: string;
}) {
  const [leases, setLeases] = useState<EmulatorLeaseRecord[]>([]);
  const [serial, setSerial] = useState("emulator-5554");
  const [platform, setPlatform] = useState<"android" | "ios">("android");
  const [rotated, setRotated] = useState(false);

  const load = useCallback(async () => {
    try {
      const list = await transport.call<EmulatorLeaseRecord[]>("emulator.lease.list", null);
      setLeases(list);
    } catch {
      // Ignore
    }
  }, [transport]);

  useEffect(() => {
    void load();
  }, [load]);

  const acquire = async () => {
    if (!serial.trim()) return;
    try {
      await transport.call("emulator.lease.acquire", {
        deviceSerial: serial.trim(),
        platform,
        workspaceId,
      });
      toast.success("Emulator lease acquired", serial.trim());
      await load();
    } catch (err) {
      toast.error("Lease failed", err instanceof Error ? err.message : String(err));
    }
  };

  const release = async (deviceSerial: string) => {
    try {
      await transport.call("emulator.lease.release", {
        deviceSerial,
        workspaceId,
      });
      toast.info("Emulator lease released", deviceSerial);
      await load();
    } catch (err) {
      toast.error("Release failed", err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex h-full flex-col gap-3 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-2.5">
        <Select
          value={platform}
          onValueChange={(v) => setPlatform(v as "android" | "ios")}
          options={[
            { value: "android", label: "Android (ADB / scrcpy)" },
            { value: "ios", label: "iOS Simulator (simctl)" },
          ]}
        />
        <input
          type="text"
          value={serial}
          onChange={(e) => setSerial(e.target.value)}
          placeholder="emulator-5554"
          className="w-44 rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1.5 font-mono text-xs"
        />
        <button
          type="button"
          onClick={() => void acquire()}
          className="rounded-md bg-[var(--color-harpia-accent)] px-3 py-1.5 font-medium text-white hover:bg-[var(--color-harpia-accent-hover)]"
        >
          Acquire Device Lease
        </button>
        <button
          type="button"
          onClick={() => setRotated((r) => !r)}
          className="ml-auto inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2.5 py-1.5 hover:bg-[var(--muted)]"
        >
          <RotateCw className="h-3.5 w-3.5" />
          Rotate
        </button>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[250px_1fr]">
        <div className="flex flex-col gap-2 overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--card)] p-2.5">
          <div className="text-[11px] font-semibold uppercase text-[var(--muted-foreground)]">
            Exclusive Leases ({leases.length})
          </div>
          {leases.length === 0 ? (
            <p className="text-[var(--muted-foreground)]">No active device leases.</p>
          ) : (
            leases.map((l) => (
              <div
                key={l.deviceSerial}
                className="flex items-center justify-between rounded-md border border-[var(--border)] bg-[var(--background)] p-2"
              >
                <div>
                  <div className="font-mono font-medium">{l.deviceSerial}</div>
                  <div className="text-[10px] text-[var(--muted-foreground)]">
                    {l.platform} - {l.state}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void release(l.deviceSerial)}
                  className="rounded px-2 py-1 text-[10px] text-red-400 hover:bg-red-500/10"
                >
                  Release
                </button>
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--app-canvas)] p-6">
          <div
            className={`flex flex-col items-center justify-center rounded-[28px] border-4 border-[var(--border)] bg-[var(--card)] p-4 shadow-2xl ${
              rotated ? "h-[280px] w-[520px]" : "h-[460px] w-[260px]"
            }`}
          >
            <Smartphone className="h-10 w-10 text-[var(--color-harpia-accent)]/75" />
            <div className="mt-2 font-medium text-[var(--foreground)]">
              {platform === "android" ? "Android Emulator Surface" : "iOS Simulator Surface"}
            </div>
            <div className="mt-1 font-mono text-[10px] text-[var(--muted-foreground)]">
              {serial}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
