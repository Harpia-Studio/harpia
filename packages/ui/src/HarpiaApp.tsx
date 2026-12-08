import { useEffect } from "react";
import {
  Activity,
  Binary,
  CheckCircle2,
  Cpu,
  FolderKanban,
  RefreshCw,
  Scale,
  Server,
  Terminal,
  X,
} from "lucide-react";
import type { AppChannel, HarpiaTransport } from "@harpia/protocol";
import { useHarpiaStore } from "./store/useHarpiaStore";

export interface HarpiaAppProps {
  transport: HarpiaTransport;
  thirdPartyLicensesText?: string;
}

function channelBadgeStyle(channel: AppChannel | null): string {
  switch (channel) {
    case "prod":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "preview":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "dev":
      return "bg-[#D9531E]/20 text-[#ff8a5b] border-[#D9531E]/40";
    case null:
      return "bg-slate-500/15 text-slate-300 border-slate-500/30";
  }
}

export function HarpiaApp({ transport, thirdPartyLicensesText }: HarpiaAppProps) {
  const {
    systemInfo,
    lastPing,
    lastBinaryEcho,
    error,
    isLoading,
    licensesOpen,
    setLicensesOpen,
    resetForTransport,
    refreshInfo,
    runPing,
    runBinaryEcho,
  } = useHarpiaStore();

  useEffect(() => {
    resetForTransport();
    void refreshInfo(transport);
  }, [resetForTransport, refreshInfo, transport]);

  useEffect(() => {
    if (!licensesOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLicensesOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [licensesOpen, setLicensesOpen]);

  const channel: AppChannel | null = systemInfo?.channel ?? null;

  return (
    <div className="flex h-full flex-col bg-harpia-bg text-harpia-text">
      {/* Top Bar */}
      <header className="flex items-center justify-between border-b border-harpia-border bg-harpia-surface px-5 py-3">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-harpia-accent/15 text-harpia-accent ring-1 ring-harpia-accent/35">
            <Terminal className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-semibold tracking-wide">
                {systemInfo?.appName ?? "Harpia Studio"}
              </h1>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider ${channelBadgeStyle(channel)}`}
              >
                {channel ?? "connecting"}
              </span>
            </div>
            <p className="text-xs text-harpia-muted">
              Rust-powered Agent Development Environment · Milestone 0 Foundation
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 font-mono text-xs text-harpia-muted">
            <Server className="h-3.5 w-3.5 text-harpia-accent" />
            {transport.endpointLabel}
          </span>
          <button
            type="button"
            onClick={() => void refreshInfo(transport)}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs font-medium text-harpia-text transition hover:border-harpia-accent/60 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setLicensesOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs font-medium text-harpia-muted transition hover:text-harpia-text"
          >
            <Scale className="h-3.5 w-3.5" />
            Licenses
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-5 overflow-auto p-6">
        {error ? (
          <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
            <strong>Transport error:</strong> {error}
          </div>
        ) : null}

        {/* Interactive End-to-End Verification Controls */}
        <section className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-col justify-between rounded-xl border border-harpia-border bg-harpia-surface p-5">
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Activity className="h-4 w-4 text-harpia-accent" />
                Live Typed JSON-RPC Roundtrip
              </div>
              <p className="mt-1 text-xs text-harpia-muted">
                Sends <code className="text-harpia-text">system.ping</code> over{" "}
                <code className="text-harpia-text">HarpiaTransport</code> to Rust{" "}
                <code className="text-harpia-text">harpia-core</code>.
              </p>
              {lastPing ? (
                <div className="mt-3 rounded-lg border border-harpia-border bg-harpia-bg p-3 font-mono text-xs">
                  <div className="text-emerald-400">
                    pong=true · {lastPing.latencyMs} ms · protocol v{lastPing.result.protocolVersion}
                  </div>
                  <div className="mt-1 text-harpia-muted">echo: {lastPing.result.echo}</div>
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => void runPing(transport)}
              className="mt-4 inline-flex w-fit items-center gap-2 rounded-md bg-harpia-accent px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-harpia-accent-hover"
            >
              <Activity className="h-3.5 w-3.5" />
              Ping Rust Core
            </button>
          </div>

          <div className="flex flex-col justify-between rounded-xl border border-harpia-border bg-harpia-surface p-5">
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Binary className="h-4 w-4 text-harpia-accent" />
                8-Byte Multiplexed Binary Channel
              </div>
              <p className="mt-1 text-xs text-harpia-muted">
                Encodes a binary frame (<code className="text-harpia-text">0x68</code> header) in TS,
                decodes in Rust, and verifies byte-for-byte echo.
              </p>
              {lastBinaryEcho ? (
                <div className="mt-3 rounded-lg border border-harpia-border bg-harpia-bg p-3 font-mono text-xs">
                  <div className={lastBinaryEcho.matched ? "text-emerald-400" : "text-red-400"}>
                    {lastBinaryEcho.matched ? "byte-exact match" : "mismatch"} · ch#
                    {lastBinaryEcho.channelId} · {lastBinaryEcho.latencyMs} ms
                  </div>
                  <div className="mt-1 truncate text-harpia-muted">
                    payload: {lastBinaryEcho.receivedText}
                  </div>
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => void runBinaryEcho(transport)}
              className="mt-4 inline-flex w-fit items-center gap-2 rounded-md border border-harpia-border bg-harpia-elevated px-3.5 py-2 text-xs font-semibold text-harpia-text transition hover:border-harpia-accent/60"
            >
              <Binary className="h-3.5 w-3.5 text-harpia-accent" />
              Test Binary Frame Echo
            </button>
          </div>
        </section>

        {/* Runtime & Channel Isolation Metadata */}
        <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
          <div className="mb-4 flex items-center gap-2 text-sm font-semibold">
            <Cpu className="h-4 w-4 text-harpia-accent" />
            Runtime & 3-Channel Isolation Identity
          </div>
          {systemInfo ? (
            <div className="grid gap-3 font-mono text-xs sm:grid-cols-2 lg:grid-cols-3">
              <InfoTile label="Channel" value={systemInfo.channel} />
              <InfoTile label="Bundle Identifier" value={systemInfo.identifier} />
              <InfoTile label="Version / Protocol" value={`v${systemInfo.appVersion} / v${systemInfo.protocolVersion}`} />
              <InfoTile label="Host OS / Arch" value={`${systemInfo.os} / ${systemInfo.arch}`} />
              <InfoTile label="Core PID" value={String(systemInfo.pid)} />
              <InfoTile label="Instance Data Dir" value={systemInfo.instanceDir} />
            </div>
          ) : (
            <div className="text-xs text-harpia-muted">Connecting to Harpia core...</div>
          )}
        </section>

        {/* Linked Rust Crates */}
        <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <FolderKanban className="h-4 w-4 text-harpia-accent" />
            Linked Rust Workspace Subsystems
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {(systemInfo?.subsystems ?? []).map((sub) => (
              <div
                key={sub.name}
                className="flex items-start gap-2.5 rounded-lg border border-harpia-border bg-harpia-bg px-3.5 py-2.5"
              >
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                <div>
                  <div className="font-mono text-xs font-semibold text-harpia-text">{sub.name}</div>
                  <div className="mt-0.5 text-xs text-harpia-muted">{sub.detail}</div>
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="flex items-center justify-between border-t border-harpia-border bg-harpia-surface px-5 py-2 text-[11px] text-harpia-muted">
        <span>Harpia Studio · getharpia.dev</span>
        <span>A product of Joao Pster (JOAO PEDRO VIANA FREITAS LTDA)</span>
      </footer>

      {/* Open Source Licenses Modal */}
      {licensesOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLicensesOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="harpia-licenses-title"
            className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-xl border border-harpia-border bg-harpia-surface shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-harpia-border px-5 py-3">
              <div
                id="harpia-licenses-title"
                className="flex items-center gap-2 text-sm font-semibold"
              >
                <Scale className="h-4 w-4 text-harpia-accent" />
                Open Source Licenses
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setLicensesOpen(false)}
                className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto whitespace-pre-wrap p-5 font-mono text-xs leading-relaxed text-harpia-muted">
              {thirdPartyLicensesText ??
                "See THIRD_PARTY_LICENSES.md in the Harpia Studio repository."}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-harpia-border bg-harpia-bg px-3 py-2">
      <div className="text-[10px] uppercase tracking-wider text-harpia-muted">{label}</div>
      <div className="mt-1 truncate text-harpia-text" title={value}>
        {value}
      </div>
    </div>
  );
}
