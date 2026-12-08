import React, { useEffect, useMemo, useState } from "react";
import { CheckCircle2, FileCode2, Keyboard, Search, Sparkles } from "lucide-react";
import type { FileTreeEntry, HarpiaTransport, WorkspaceRecord } from "@harpia/protocol";
import { Dialog, ShortcutKeyCombo, ToggleGroup } from "../ui";
import { useAppearanceStore } from "../../store/slices/appearanceSlice";
import type { ThemeLook, ThemeMode } from "../../appearance/themeEngine";
import { useTranslation } from "../../i18n";

// --- Quick Open File Finder (Cmd/Ctrl+P) ---

export interface QuickOpenModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transport: HarpiaTransport;
  workspace: WorkspaceRecord | null;
  onSelectFile: (relativePath: string) => void;
}

export function QuickOpenModal({
  open,
  onOpenChange,
  transport,
  workspace,
  onSelectFile,
}: QuickOpenModalProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<FileTreeEntry[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    if (!open || !workspace) return;
    setQuery("");
    setSelectedIdx(0);
    void transport
      .call<FileTreeEntry[]>("file.listDir", {
        workspaceId: workspace.id,
        relativePath: "",
      })
      .then((list) => setEntries(list.filter((e) => !e.isDir)))
      .catch(() => setEntries([]));
  }, [open, transport, workspace]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.name.toLowerCase().includes(q) || e.relativePath.toLowerCase().includes(q)
    );
  }, [entries, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[65] flex items-start justify-center bg-black/55 pt-[14vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Quick Open File"
        className="harpia-modal-surface flex w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--dialog-surface)] shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
          <Search className="h-4 w-4 text-[var(--muted-foreground)]" />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                onOpenChange(false);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter" && filtered[selectedIdx]) {
                onSelectFile(filtered[selectedIdx].relativePath);
                onOpenChange(false);
              }
            }}
            placeholder={t("palette.quickOpenPlaceholder")}
            className="w-full bg-transparent text-xs text-[var(--foreground)] focus:outline-none"
          />
          <ShortcutKeyCombo keys={["Esc"]} />
        </div>

        <div className="max-h-72 overflow-y-auto p-1.5">
          {!workspace ? (
            <div className="px-3 py-6 text-center text-xs text-[var(--muted-foreground)]">
              Select a workspace first to open files.
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-[var(--muted-foreground)]">
              No matching files in workspace root.
            </div>
          ) : (
            filtered.map((entry, idx) => (
              <button
                key={entry.relativePath}
                type="button"
                onClick={() => {
                  onSelectFile(entry.relativePath);
                  onOpenChange(false);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs ${
                  idx === selectedIdx
                    ? "bg-[var(--tab-active)] text-[var(--foreground)]"
                    : "text-[var(--muted-foreground)] hover:bg-[var(--muted)]"
                }`}
              >
                <span className="flex items-center gap-2 truncate font-mono">
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--color-harpia-accent)]" />
                  <span className="truncate">{entry.relativePath}</span>
                </span>
                <span className="harpia-tabular shrink-0 text-[10px]">{entry.sizeBytes}B</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// --- Setup Guide & Onboarding Modal ---

export function SetupGuideModal({
  open,
  onOpenChange,
  transport,
  projectCount,
  onAddProject,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transport: HarpiaTransport;
  projectCount: number;
  onAddProject: () => void;
}) {
  const prefs = useAppearanceStore((s) => s.preferences);
  const setThemeMode = useAppearanceStore((s) => s.setThemeMode);
  const setThemeLook = useAppearanceStore((s) => s.setThemeLook);
  const [step, setStep] = useState<"setup" | "tips">("setup");

  const checklist = [
    { done: projectCount > 0, label: "Add your first local Git repository or folder project" },
    { done: true, label: "Configure theme and visual look (Dark / Light / System)" },
    { done: true, label: "Use Cmd/Ctrl+K for Command Palette and Cmd/Ctrl+P for Quick Open" },
    { done: true, label: "Split panes right/down from any workspace tab group" },
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        <span className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[var(--color-harpia-accent)]" />
          Harpia Studio Setup Guide
        </span>
      }
      maxWidthClass="max-w-xl"
    >
      <div className="flex flex-col gap-4 text-xs">
        <ToggleGroup
          value={step}
          onValueChange={(v) => setStep(v as "setup" | "tips")}
          options={[
            { value: "setup", label: "Getting Started" },
            { value: "tips", label: "Shortcuts & Tips" },
          ]}
        />

        {step === "setup" ? (
          <>
            <div className="flex flex-col gap-2">
              {checklist.map((item, idx) => (
                <div
                  key={idx}
                  className="flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 py-2"
                >
                  <CheckCircle2
                    className={`h-4 w-4 shrink-0 ${
                      item.done ? "text-emerald-400" : "text-[var(--muted-foreground)]"
                    }`}
                  />
                  <span>{item.label}</span>
                </div>
              ))}
            </div>

            <div className="flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] p-3">
              <div className="font-medium">Appearance Quick Pick</div>
              <div className="flex flex-wrap items-center gap-2">
                <ToggleGroup
                  value={prefs.themeMode}
                  onValueChange={(v) => setThemeMode(v as ThemeMode, transport)}
                  options={[
                    { value: "dark", label: "Dark" },
                    { value: "light", label: "Light" },
                    { value: "system", label: "System" },
                  ]}
                />
                <ToggleGroup
                  value={prefs.themeLook}
                  onValueChange={(v) => setThemeLook(v as ThemeLook, transport)}
                  options={[
                    { value: "harpia-charcoal", label: "Charcoal" },
                    { value: "midnight-slate", label: "Slate" },
                    { value: "obsidian-mono", label: "Obsidian" },
                  ]}
                />
              </div>
            </div>

            {projectCount === 0 && (
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onAddProject();
                }}
                className="rounded-md bg-[var(--color-harpia-accent)] px-3.5 py-2 text-xs font-medium text-white hover:bg-[var(--color-harpia-accent-hover)]"
              >
                Add First Project
              </button>
            )}
          </>
        ) : (
          <div className="flex flex-col gap-2">
            {[
              { label: "Command & Workspace Jump Palette", keys: ["Ctrl/Cmd", "K"] },
              { label: "Quick Open File in Workspace", keys: ["Ctrl/Cmd", "P"] },
              { label: "Toggle Left Sidebar", keys: ["Ctrl/Cmd", "B"] },
              { label: "Toggle Right Sidebar", keys: ["Ctrl/Cmd", "Alt", "B"] },
              { label: "Cycle Recent Tabs (MRU)", keys: ["Ctrl", "Tab"] },
              { label: "Zoom In / Out / Reset", keys: ["Ctrl/Cmd", "+ / - / 0"] },
              { label: "Open Settings", keys: ["Ctrl/Cmd", ","] },
            ].map((row) => (
              <div
                key={row.label}
                className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 py-2"
              >
                <span className="flex items-center gap-2">
                  <Keyboard className="h-3.5 w-3.5 text-[var(--muted-foreground)]" />
                  {row.label}
                </span>
                <ShortcutKeyCombo keys={row.keys} />
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}
