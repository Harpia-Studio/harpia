import React, { useEffect, useState } from "react";
import { HardDrive, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import type {
  CleanupReport,
  CreateWorkspaceParams,
  HarpiaTransport,
  ProjectRecord,
  WorkspaceSpaceReport,
} from "@harpia/protocol";
import { Dialog, Select, toast } from "../ui";

const WORKSPACE_EMOJIS = ["🚀", "🛠️", "🧪", "🔥", "⚡", "🧭", "📦", "🔒", "🎨", "🧠"];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// --- New Workspace Composer Modal ---

export interface NewWorkspaceComposerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: ProjectRecord[];
  defaultProjectId: string | null;
  onCreate: (params: CreateWorkspaceParams) => Promise<void>;
}

export function NewWorkspaceComposerModal({
  open,
  onOpenChange,
  projects,
  defaultProjectId,
  onCreate,
}: NewWorkspaceComposerModalProps) {
  const [projectId, setProjectId] = useState(defaultProjectId ?? projects[0]?.id ?? "");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [baseRef, setBaseRef] = useState("HEAD");
  const [emoji, setEmoji] = useState("🚀");
  const [sparseRaw, setSparseRaw] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setProjectId(defaultProjectId ?? projects[0]?.id ?? "");
      setError(null);
    }
  }, [open, defaultProjectId, projects]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId) {
      setError("Select a project first.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const sparsePaths = sparseRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await onCreate({
        projectId,
        name: name.trim() || branch.trim() || `ws-${Date.now().toString(36)}`,
        branch: branch.trim() || null,
        baseRef: baseRef.trim() || null,
        parentWorkspaceId: null,
        emoji,
        sparsePaths: sparsePaths.length > 0 ? sparsePaths : null,
        allowHooks: false,
      });
      toast.success("Workspace created", branch.trim() || name.trim() || "New worktree ready");
      setName("");
      setBranch("");
      setSparseRaw("");
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        <span className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[var(--color-harpia-accent)]" />
          New Workspace Composer
        </span>
      }
      description="Create an isolated git worktree with custom branch, base ref, emoji and sparse checkout."
      maxWidthClass="max-w-xl"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
        <div className="flex flex-col gap-1">
          <label className="font-medium text-[var(--muted-foreground)]">Project</label>
          <Select
            value={projectId}
            onValueChange={setProjectId}
            options={projects.map((p) => ({ value: p.id, label: `${p.name} (${p.rootPath})` }))}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <label className="font-medium text-[var(--muted-foreground)]">Workspace Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. auth-refactor (auto if blank)"
              className="rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1.5 text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="font-medium text-[var(--muted-foreground)]">Emoji</label>
            <div className="flex flex-wrap gap-1">
              {WORKSPACE_EMOJIS.map((em) => (
                <button
                  key={em}
                  type="button"
                  onClick={() => setEmoji(em)}
                  className={`flex h-7 w-7 items-center justify-center rounded border text-sm ${
                    emoji === em
                      ? "border-[var(--color-harpia-accent)] bg-[var(--color-harpia-accent)]/15"
                      : "border-[var(--border)] bg-[var(--card)]"
                  }`}
                >
                  {em}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <label className="font-medium text-[var(--muted-foreground)]">Branch Name</label>
            <input
              type="text"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder="feat/my-branch"
              className="rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1.5 font-mono text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="font-medium text-[var(--muted-foreground)]">Base Ref</label>
            <input
              type="text"
              value={baseRef}
              onChange={(e) => setBaseRef(e.target.value)}
              placeholder="HEAD or origin/main"
              className="rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1.5 font-mono text-xs"
            />
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <label className="font-medium text-[var(--muted-foreground)]">
            Sparse Checkout Paths (comma-separated, optional)
          </label>
          <input
            type="text"
            value={sparseRaw}
            onChange={(e) => setSparseRaw(e.target.value)}
            placeholder="packages/ui, crates/harpia-core"
            className="rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1.5 font-mono text-xs"
          />
        </div>

        {error && (
          <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-red-300">
            {error}
          </div>
        )}

        <div className="mt-2 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="rounded-md border border-[var(--border)] px-3 py-1.5 text-xs hover:bg-[var(--muted)]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || !projectId}
            className="rounded-md bg-[var(--color-harpia-accent)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--color-harpia-accent-hover)] disabled:opacity-50"
          >
            {submitting ? "Creating worktree..." : "Create Workspace"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// --- Workspace Cleanup Dialog ---

export interface WorkspaceCleanupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transport: HarpiaTransport;
  onCleaned?: () => void;
}

export function WorkspaceCleanupDialog({
  open,
  onOpenChange,
  transport,
  onCleaned,
}: WorkspaceCleanupDialogProps) {
  const [report, setReport] = useState<CleanupReport | null>(null);
  const [loading, setLoading] = useState(false);

  const runScan = async (dryRun: boolean) => {
    setLoading(true);
    try {
      const res = await transport.call<CleanupReport>("workspace.cleanup", {
        dryRun,
        retentionLimit: null,
      });
      setReport(res);
      if (!dryRun) {
        toast.success(
          "Cleanup complete",
          `Removed ${res.removedIds.length} archived worktrees`
        );
        onCleaned?.();
      }
    } catch (err) {
      toast.error("Cleanup failed", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void runScan(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        <span className="flex items-center gap-2">
          <Trash2 className="h-4 w-4 text-[var(--color-harpia-accent)]" />
          Workspace Cleanup
        </span>
      }
      description="Safely prune archived worktrees while respecting active terminal, editor and orchestration safety holds."
      footer={
        <>
          <button
            type="button"
            onClick={() => void runScan(true)}
            disabled={loading}
            className="rounded-md border border-[var(--border)] px-3 py-1.5 text-xs hover:bg-[var(--muted)]"
          >
            Re-scan
          </button>
          <button
            type="button"
            onClick={() => void runScan(false)}
            disabled={loading || !report || report.removedIds.length === 0}
            className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-40"
          >
            Prune Eligible ({report?.removedIds.length ?? 0})
          </button>
        </>
      }
    >
      {loading && !report ? (
        <div className="py-6 text-center text-xs text-[var(--muted-foreground)]">
          Scanning workspaces...
        </div>
      ) : report ? (
        <div className="flex flex-col gap-3 text-xs">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-2.5">
              <div className="text-[10px] text-[var(--muted-foreground)]">
                {report.dryRun ? "Eligible" : "Removed"}
              </div>
              <div className="harpia-tabular mt-0.5 text-base font-semibold">
                {report.removedIds.length}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-2.5">
              <div className="text-[10px] text-[var(--muted-foreground)]">Protected</div>
              <div className="harpia-tabular mt-0.5 text-base font-semibold">
                {report.heldIds.length}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-2.5">
              <div className="text-[10px] text-[var(--muted-foreground)]">Reclaimed</div>
              <div className="harpia-tabular mt-0.5 text-base font-semibold">
                {formatBytes(report.reclaimedBytes)}
              </div>
            </div>
          </div>

          {report.heldIds.length > 0 && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5">
              <div className="font-medium text-amber-300">Safety Holds Active</div>
              <ul className="mt-1 list-disc pl-4 text-[11px] text-[var(--muted-foreground)]">
                {report.heldIds.map((entry: string, idx: number) => (
                  <li key={idx}>{entry}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : null}
    </Dialog>
  );
}

// --- Workspace Space Manager Panel ---

export function WorkspaceSpacePanel({
  transport,
  onOpenCleanup,
}: {
  transport: HarpiaTransport;
  onOpenCleanup?: () => void;
}) {
  const [report, setReport] = useState<WorkspaceSpaceReport | null>(null);
  const [loading, setLoading] = useState(false);

  const scan = async () => {
    setLoading(true);
    try {
      const res = await transport.call<WorkspaceSpaceReport>("workspace.spaceAnalysis", null);
      setReport(res);
    } catch (err) {
      toast.error("Space scan failed", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport]);

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-[var(--border)] bg-[var(--card)] p-4 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold">
          <HardDrive className="h-4 w-4 text-[var(--color-harpia-accent)]" />
          Workspace Disk Space Manager
        </div>
        <div className="flex items-center gap-2">
          {onOpenCleanup && (
            <button
              type="button"
              onClick={onOpenCleanup}
              className="rounded-md border border-[var(--border)] px-2.5 py-1 text-[11px] hover:bg-[var(--muted)]"
            >
              Open Cleanup
            </button>
          )}
          <button
            type="button"
            onClick={() => void scan()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2.5 py-1 text-[11px] hover:bg-[var(--muted)]"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            Scan
          </button>
        </div>
      </div>

      {report && (
        <>
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-2.5">
              <div className="text-[10px] text-[var(--muted-foreground)]">Total Footprints</div>
              <div className="harpia-tabular mt-0.5 text-sm font-semibold">
                {formatBytes(report.totalBytes)}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-2.5">
              <div className="text-[10px] text-[var(--muted-foreground)]">Reclaimable</div>
              <div className="harpia-tabular mt-0.5 text-sm font-semibold text-amber-400">
                {formatBytes(report.reclaimableBytes)}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border)] bg-[var(--background)] p-2.5">
              <div className="text-[10px] text-[var(--muted-foreground)]">Workspaces</div>
              <div className="harpia-tabular mt-0.5 text-sm font-semibold">
                {report.items.length}
              </div>
            </div>
          </div>

          <div className="max-h-64 overflow-y-auto rounded-lg border border-[var(--border)]">
            <table className="w-full text-left text-[11px]">
              <thead className="border-b border-[var(--border)] bg-[var(--muted)] text-[var(--muted-foreground)]">
                <tr>
                  <th className="px-2.5 py-1.5">Workspace</th>
                  <th className="px-2.5 py-1.5">Status</th>
                  <th className="px-2.5 py-1.5 text-right">Size</th>
                </tr>
              </thead>
              <tbody>
                {report.items.map((item) => (
                  <tr key={item.workspaceId} className="border-b border-[var(--border)]/50">
                    <td className="px-2.5 py-1.5 font-mono">{item.name}</td>
                    <td className="px-2.5 py-1.5">
                      {item.isArchived ? "Archived" : "Active"}
                    </td>
                    <td className="harpia-tabular px-2.5 py-1.5 text-right font-mono">
                      {formatBytes(item.sizeBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
