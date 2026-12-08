import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  GitBranch,
  Server,
  Shield,
  SlidersHorizontal,
  Stethoscope,
  Terminal,
  Trash2,
  AlertTriangle,
} from "lucide-react";
import type {
  AppChannel,
  DoctorReport,
  GitStatusSummary,
  HarpiaTransport,
  TerminalSessionInfo,
  VaultStatusInfo,
  WorkspaceRecord,
} from "@harpia/protocol";
import type { SettingsTabId, StatusBarVisibility } from "../store/useHarpiaStore";

export interface StatusBarProps {
  transport: HarpiaTransport;
  channel: AppChannel | null;
  selectedWorkspace: WorkspaceRecord | null;
  selectedGitStatus?: GitStatusSummary;
  visibility: StatusBarVisibility;
  onToggleWidget: (key: keyof StatusBarVisibility) => void;
  onOpenSettings: (tab: SettingsTabId) => void;
}

export function StatusBar({
  transport,
  channel,
  selectedWorkspace,
  selectedGitStatus,
  visibility,
  onToggleWidget,
  onOpenSettings,
}: StatusBarProps) {
  const [terminals, setTerminals] = useState<TerminalSessionInfo[]>([]);
  const [vaultStatus, setVaultStatus] = useState<VaultStatusInfo | null>(null);
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null);
  const [doctorError, setDoctorError] = useState(false);
  const [ptyPopoverOpen, setPtyPopoverOpen] = useState(false);
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const footerRef = useRef<HTMLElement | null>(null);
  const epochRef = useRef(0);

  const refreshLightweight = useCallback(async () => {
    const epoch = epochRef.current;
    const [termRes, vaultRes] = await Promise.allSettled([
      transport.call<TerminalSessionInfo[]>("terminal.list", null),
      transport.call<VaultStatusInfo>("vault.status", null),
    ]);
    if (epoch !== epochRef.current) return;
    if (termRes.status === "fulfilled") setTerminals(termRes.value);
    if (vaultRes.status === "fulfilled") setVaultStatus(vaultRes.value);
  }, [transport]);

  const refreshDoctorOnce = useCallback(async () => {
    const epoch = epochRef.current;
    try {
      const report = await transport.call<DoctorReport>("diagnostics.doctor", null);
      if (epoch !== epochRef.current) return;
      setDoctorReport(report);
      setDoctorError(false);
    } catch {
      if (epoch !== epochRef.current) return;
      setDoctorError(true);
    }
  }, [transport]);

  useEffect(() => {
    epochRef.current += 1;
    setTerminals([]);
    setVaultStatus(null);
    setDoctorReport(null);
    setDoctorError(false);
    let cancelled = false;
    let timeoutId: number | null = null;

    void refreshDoctorOnce();
    const poll = async () => {
      await refreshLightweight();
      if (!cancelled) {
        timeoutId = window.setTimeout(() => {
          void poll();
        }, 15000);
      }
    };
    void poll();

    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [refreshLightweight, refreshDoctorOnce]);

  useEffect(() => {
    if (!ptyPopoverOpen && !customizerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPtyPopoverOpen(false);
        setCustomizerOpen(false);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (footerRef.current && !footerRef.current.contains(event.target as Node)) {
        setPtyPopoverOpen(false);
        setCustomizerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [ptyPopoverOpen, customizerOpen]);

  const killTerminal = async (id: string) => {
    try {
      await transport.call("terminal.kill", { id });
      await refreshLightweight();
    } catch {
      // ignore if already exited
    }
  };

  const dirtyCount = selectedGitStatus
    ? selectedGitStatus.staged + selectedGitStatus.unstaged + selectedGitStatus.untracked
    : 0;

  const doctorWarnCount = doctorReport
    ? doctorReport.checks.filter((c) => c.status === "warn").length
    : 0;
  const doctorFailCount = doctorReport
    ? doctorReport.checks.filter((c) => c.status === "fail").length
    : 0;

  return (
    <footer
      ref={footerRef}
      onContextMenu={(e) => {
        e.preventDefault();
        setPtyPopoverOpen(false);
        setCustomizerOpen((prev) => !prev);
      }}
      className="relative flex h-7 shrink-0 items-center justify-between border-t border-harpia-border bg-[#12151b] px-3 text-[11px] text-harpia-muted select-none"
    >
      {/* Left cluster: Channel, Transport, Git */}
      <div className="flex min-w-0 items-center gap-3">
        {visibility.channel ? (
          <span className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wider text-harpia-text">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                channel === "prod"
                  ? "bg-emerald-400"
                  : channel === "preview"
                    ? "bg-amber-400"
                    : "bg-harpia-accent"
              }`}
            />
            {channel ?? "dev"}
          </span>
        ) : null}

        {visibility.transport ? (
          <span className="inline-flex items-center gap-1 text-harpia-muted">
            <Server className="h-3 w-3 text-harpia-accent" />
            {transport.kind === "tauri-ipc" ? "Tauri IPC" : "Remote WS"}
          </span>
        ) : null}

        {visibility.git && selectedWorkspace ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-harpia-text">
            <GitBranch className="h-3 w-3 shrink-0 text-harpia-accent" />
            <span className="max-w-[160px] truncate">
              {selectedGitStatus?.branch ?? selectedWorkspace.branch ?? selectedWorkspace.name}
            </span>
            {dirtyCount > 0 ? (
              <span className="harpia-tabular rounded bg-amber-500/15 px-1 text-[10px] text-amber-300">
                {dirtyCount} dirty
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      {/* Right cluster: Live PTYs, Vault Posture, Doctor, Customizer */}
      <div className="flex items-center gap-2">
        {visibility.terminals ? (
          <div className="relative">
            <button
              type="button"
              aria-expanded={ptyPopoverOpen}
              onClick={() => {
                setCustomizerOpen(false);
                setPtyPopoverOpen((prev) => !prev);
              }}
              className="harpia-tabular inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
              title="Active PTY sessions"
            >
              <Terminal className="h-3 w-3 text-harpia-accent" />
              <span>{terminals.length} PTY</span>
            </button>

            {ptyPopoverOpen ? (
              <div
                role="dialog"
                aria-label="Live PTY Sessions"
                className="harpia-modal-surface absolute right-0 bottom-8 z-40 w-72 rounded-lg border border-harpia-border bg-harpia-surface p-2.5 shadow-2xl"
              >
                <div className="mb-2 flex items-center justify-between text-xs font-semibold text-harpia-text">
                  <span>Active PTY Sessions ({terminals.length})</span>
                  <button
                    type="button"
                    onClick={() => void refreshLightweight()}
                    className="text-[11px] font-normal text-harpia-muted hover:text-harpia-text"
                  >
                    Refresh
                  </button>
                </div>
                {terminals.length === 0 ? (
                  <p className="py-3 text-center text-[11px] text-harpia-muted">
                    No active terminal sessions.
                  </p>
                ) : (
                  <div className="max-h-48 space-y-1.5 overflow-y-auto">
                    {terminals.map((term) => (
                      <div
                        key={term.id}
                        className="flex items-center justify-between gap-2 rounded border border-harpia-border bg-harpia-bg px-2 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-harpia-text">
                            {term.title || term.shell}
                          </div>
                          <div className="truncate font-mono text-[10px] text-harpia-muted">
                            {term.cwd}
                          </div>
                        </div>
                        <button
                          type="button"
                          aria-label={`Kill terminal ${term.title || term.id}`}
                          onClick={() => void killTerminal(term.id)}
                          className="rounded p-1 text-harpia-muted hover:bg-red-500/15 hover:text-red-300"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        ) : null}

        {visibility.vault ? (
          <button
            type="button"
            onClick={() => onOpenSettings("vault")}
            className="harpia-tabular inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
            title="Security Vault & OS Secret Shield"
          >
            <Shield className="h-3 w-3 text-emerald-400" />
            <span>
              Vault {vaultStatus ? `${vaultStatus.secretCount}s/${vaultStatus.cliProfileCount}c` : "..."}
            </span>
          </button>
        ) : null}

        {visibility.doctor ? (
          <button
            type="button"
            onClick={() => onOpenSettings("doctor")}
            className="harpia-tabular inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
            title="Environment Doctor"
          >
            {doctorError || doctorFailCount > 0 ? (
              <AlertTriangle className="h-3 w-3 text-red-400" />
            ) : !doctorReport ? (
              <Stethoscope className="h-3 w-3 text-harpia-muted" />
            ) : doctorWarnCount > 0 ? (
              <Stethoscope className="h-3 w-3 text-amber-400" />
            ) : (
              <CheckCircle2 className="h-3 w-3 text-emerald-400" />
            )}
            <span>
              {doctorError
                ? "Doctor err"
                : !doctorReport
                  ? "Doctor ..."
                  : doctorFailCount > 0
                    ? `Doctor (${doctorFailCount} fail)`
                    : doctorWarnCount > 0
                      ? `Doctor (${doctorWarnCount} warn)`
                      : "Doctor OK"}
            </span>
          </button>
        ) : null}

        <div className="relative">
          <button
            type="button"
            aria-label="Customize status bar widgets"
            aria-expanded={customizerOpen}
            onClick={() => {
              setPtyPopoverOpen(false);
              setCustomizerOpen((prev) => !prev);
            }}
            className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
            title="Customize status bar"
          >
            <SlidersHorizontal className="h-3 w-3" />
          </button>

          {customizerOpen ? (
            <div
              role="dialog"
              aria-label="Status bar visibility"
              className="harpia-modal-surface absolute right-0 bottom-8 z-40 w-52 rounded-lg border border-harpia-border bg-harpia-surface p-2.5 shadow-2xl"
            >
              <div className="mb-2 text-xs font-semibold text-harpia-text">Status Bar Items</div>
              <div className="space-y-1">
                {(
                  [
                    ["channel", "Channel Badge"],
                    ["transport", "Transport Mode"],
                    ["git", "Git Branch & Status"],
                    ["terminals", "Live PTY Sessions"],
                    ["vault", "Security Vault"],
                    ["doctor", "Environment Doctor"],
                  ] as const
                ).map(([key, label]) => (
                  <label
                    key={key}
                    className="flex cursor-pointer items-center justify-between rounded px-1.5 py-1 text-xs text-harpia-text hover:bg-harpia-elevated"
                  >
                    <span>{label}</span>
                    <input
                      type="checkbox"
                      checked={visibility[key]}
                      onChange={() => onToggleWidget(key)}
                      className="accent-[#D9531E]"
                    />
                  </label>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </footer>
  );
}
