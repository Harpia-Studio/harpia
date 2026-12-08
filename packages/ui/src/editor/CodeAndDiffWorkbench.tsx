import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileCode,
  FileText,
  Folder,
  GitCommitHorizontal,
  GitCompare,
  GitPullRequest,
  Minus,
  Plus,
  RefreshCw,
  Save,
  Search,
  WrapText,
} from "lucide-react";
import { ConflictReviewBanner, RichDiffView } from "./RichDiffAndConflictView";
import { CsvGridViewer, RichMarkdownToolbar } from "./DocumentAndMediaViewers";
import type {
  FileTreeEntry,
  GitBlameInfo,
  GitChangedFile,
  GitCommitLogEntry,
  GitDiffMode,
  GitDiffResult,
  HarpiaTransport,
  HostedReviewInfo,
  ReadWorkspaceFileResult,
  SearchResult,
  WriteWorkspaceFileResult,
} from "@harpia/protocol";

export interface CodeAndDiffWorkbenchProps {
  transport: HarpiaTransport;
  workspaceId: string;
  isGitWorkspace: boolean;
}

type WorkbenchTab = "files" | "diff" | "graph" | "search";

interface NotebookCell {
  cell_type?: string;
  source?: string[] | string;
}

function parseCsvRows(content: string): string[][] {
  const firstLine = content.split(/\r?\n/, 1)[0] ?? "";
  const delim = firstLine.includes("\t")
    ? "\t"
    : firstLine.split(";").length > firstLine.split(",").length
      ? ";"
      : ",";
  return content
    .split(/\r?\n/)
    .filter((l) => l.length > 0)
    .slice(0, 200)
    .map((line) => line.split(delim).map((cell) => cell.trim()));
}

function parseNotebookCells(content: string): NotebookCell[] | null {
  try {
    const parsed = JSON.parse(content) as { cells?: NotebookCell[] };
    return Array.isArray(parsed.cells) ? parsed.cells : null;
  } catch {
    return null;
  }
}

function isSafeHttpUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

export function CodeAndDiffWorkbench({
  transport,
  workspaceId,
  isGitWorkspace,
}: CodeAndDiffWorkbenchProps) {
  const [tab, setTab] = useState<WorkbenchTab>("files");
  const [error, setError] = useState<string | null>(null);

  // Files & Editor state
  const [currentDir, setCurrentDir] = useState<string>("");
  const [entries, setEntries] = useState<FileTreeEntry[]>([]);
  const [openFile, setOpenFile] = useState<ReadWorkspaceFileResult | null>(null);
  const [draftContent, setDraftContent] = useState<string>("");
  const [previewMode, setPreviewMode] = useState<boolean>(false);
  const [wordWrap, setWordWrap] = useState<boolean>(true);
  const [blame, setBlame] = useState<GitBlameInfo | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [gitBusy, setGitBusy] = useState<boolean>(false);
  const openSeqRef = useRef<number>(0);
  const dirSeqRef = useRef<number>(0);
  const gitSeqRef = useRef<number>(0);
  const logSeqRef = useRef<number>(0);
  const searchSeqRef = useRef<number>(0);
  const dirtySyncChainRef = useRef<Promise<void>>(Promise.resolve());
  const lastDirtySigRef = useRef<string | null>(null);

  // Diff & Source Control state
  const [changedFiles, setChangedFiles] = useState<GitChangedFile[]>([]);
  const [diffMode, setDiffMode] = useState<GitDiffMode>("uncommitted");
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [diffResult, setDiffResult] = useState<GitDiffResult | null>(null);
  const [commitMsg, setCommitMsg] = useState<string>("");
  const [hostedReview, setHostedReview] = useState<HostedReviewInfo | null>(null);

  // Git Graph state
  const [commits, setCommits] = useState<GitCommitLogEntry[]>([]);

  // Ripgrep Search state
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [searchRegex, setSearchRegex] = useState<boolean>(false);
  const [searchResult, setSearchResult] = useState<SearchResult | null>(null);

  const isDirty =
    openFile !== null && !openFile.isBinary && !openFile.truncated && draftContent !== openFile.content;

  // Sync unsaved dirty state to Rust `UnsavedEditorHoldRegistry` (fail-closed Cleanup hold).
  // Serialized via `dirtySyncChainRef` and intentionally NOT cleared on unmount so
  // switching workspaces or archiving never defeats the cleanup safety hold.
  useEffect(() => {
    const dirtyPaths = isDirty && openFile ? [openFile.relativePath] : [];
    const sig = `${workspaceId}:${dirtyPaths.join("\0")}`;
    if (lastDirtySigRef.current === null && dirtyPaths.length === 0) {
      return;
    }
    if (lastDirtySigRef.current === sig) {
      return;
    }
    lastDirtySigRef.current = sig;
    dirtySyncChainRef.current = dirtySyncChainRef.current.then(() =>
      transport
        .call("editor.setDirty", { workspaceId, dirtyPaths })
        .then(() => undefined)
        .catch(() => undefined)
    );
  }, [isDirty, openFile, transport, workspaceId]);

  const loadDir = useCallback(
    async (rel: string) => {
      const seq = ++dirSeqRef.current;
      setError(null);
      try {
        const list = await transport.call<FileTreeEntry[]>("file.listDir", {
          workspaceId,
          relativePath: rel || null,
        });
        if (seq !== dirSeqRef.current) return;
        setCurrentDir(rel);
        setEntries(list);
      } catch (err) {
        if (seq !== dirSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [transport, workspaceId]
  );

  const openFilePath = useCallback(
    async (relPath: string) => {
      if (
        isDirty &&
        openFile &&
        openFile.relativePath !== relPath &&
        typeof window !== "undefined" &&
        !window.confirm(`Discard unsaved changes to ${openFile.relativePath}?`)
      ) {
        return;
      }
      const seq = ++openSeqRef.current;
      setError(null);
      setBlame(null);
      try {
        const res = await transport.call<ReadWorkspaceFileResult>("file.read", {
          workspaceId,
          relativePath: relPath,
          maxBytes: null,
        });
        if (seq !== openSeqRef.current) return;
        setOpenFile(res);
        setDraftContent(res.content);
        setPreviewMode(
          res.language === "csv" || res.language === "jupyter" || res.language === "markdown"
        );
        setTab("files");
        if (isGitWorkspace && !res.isBinary) {
          void transport
            .call<GitBlameInfo>("git.blame", {
              workspaceId,
              relativePath: relPath,
              line: 1,
            })
            .then((info) => {
              if (seq === openSeqRef.current) setBlame(info);
            })
            .catch(() => {
              if (seq === openSeqRef.current) setBlame(null);
            });
        }
      } catch (err) {
        if (seq !== openSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [isDirty, isGitWorkspace, openFile, transport, workspaceId]
  );

  const saveOpenFile = useCallback(async () => {
    if (!openFile || openFile.isBinary || openFile.truncated || saving) return;
    const savingSeq = openSeqRef.current;
    const savingPath = openFile.relativePath;
    const savingContent = draftContent;
    const savingSha = openFile.sha256;
    setSaving(true);
    setError(null);
    try {
      const res = await transport.call<WriteWorkspaceFileResult>("file.write", {
        workspaceId,
        relativePath: savingPath,
        content: savingContent,
        expectedSha256: savingSha,
      });
      if (savingSeq !== openSeqRef.current) return;
      setOpenFile((prev) =>
        prev && prev.relativePath === savingPath
          ? {
              ...prev,
              content: savingContent,
              sha256: res.sha256,
              sizeBytes: res.bytesWritten,
            }
          : prev
      );
    } catch (err) {
      if (savingSeq !== openSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [draftContent, openFile, saving, transport, workspaceId]);

  const refreshGit = useCallback(async () => {
    if (!isGitWorkspace) return;
    const seq = ++gitSeqRef.current;
    setError(null);
    const [filesRes, diffRes, reviewRes] = await Promise.allSettled([
      transport.call<GitChangedFile[]>("git.changedFiles", { id: workspaceId, force: null }),
      transport.call<GitDiffResult>("git.diff", {
        workspaceId,
        relativePath: selectedDiffPath,
        mode: diffMode,
        baseRef: null,
      }),
      transport.call<HostedReviewInfo | null>("git.hostedReview", {
        id: workspaceId,
        force: null,
      }),
    ]);
    if (seq !== gitSeqRef.current) return;
    const errors: string[] = [];
    if (filesRes.status === "fulfilled") {
      setChangedFiles(filesRes.value);
    } else {
      errors.push(
        filesRes.reason instanceof Error ? filesRes.reason.message : String(filesRes.reason)
      );
    }
    if (diffRes.status === "fulfilled") {
      setDiffResult(diffRes.value);
    } else {
      setDiffResult(null);
      errors.push(
        diffRes.reason instanceof Error ? diffRes.reason.message : String(diffRes.reason)
      );
    }
    if (reviewRes.status === "fulfilled") {
      setHostedReview(reviewRes.value);
    }
    if (errors.length > 0) {
      setError(errors[0] ?? null);
    }
  }, [diffMode, isGitWorkspace, selectedDiffPath, transport, workspaceId]);

  const refreshLog = useCallback(async () => {
    if (!isGitWorkspace) return;
    const seq = ++logSeqRef.current;
    setError(null);
    try {
      const list = await transport.call<GitCommitLogEntry[]>("git.log", {
        workspaceId,
        limit: 40,
      });
      if (seq !== logSeqRef.current) return;
      setCommits(list);
    } catch (err) {
      if (seq !== logSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [isGitWorkspace, transport, workspaceId]);

  const runSearch = useCallback(async () => {
    if (!searchQuery.trim()) return;
    const seq = ++searchSeqRef.current;
    setError(null);
    try {
      const res = await transport.call<SearchResult>("workspace.search", {
        workspaceId,
        query: searchQuery.trim(),
        caseSensitive: false,
        regex: searchRegex,
        maxResults: 100,
        timeoutMs: 5000,
      });
      if (seq !== searchSeqRef.current) return;
      setSearchResult(res);
    } catch (err) {
      if (seq !== searchSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [searchQuery, searchRegex, transport, workspaceId]);

  useEffect(() => {
    void loadDir("");
  }, [loadDir]);

  useEffect(() => {
    if (tab === "diff") void refreshGit();
    if (tab === "graph") void refreshLog();
  }, [tab, refreshGit, refreshLog]);

  const handleStageToggle = async (file: GitChangedFile) => {
    if (gitBusy) return;
    setGitBusy(true);
    setError(null);
    try {
      await transport.call("git.stage", {
        workspaceId,
        paths: [file.relativePath],
        unstage: file.staged && !file.unstaged,
      });
      await refreshGit();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGitBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!commitMsg.trim() || gitBusy) return;
    setGitBusy(true);
    setError(null);
    try {
      await transport.call("git.commit", {
        workspaceId,
        message: commitMsg.trim(),
        amend: false,
      });
      setCommitMsg("");
      await refreshGit();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGitBusy(false);
    }
  };

  return (
    <section className="flex h-[440px] flex-col rounded-xl border border-harpia-border bg-harpia-surface p-3">
      {/* Header Tabs */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-harpia-border pb-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab("files")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
              tab === "files"
                ? "bg-[#D9531E]/20 text-white"
                : "text-harpia-muted hover:text-white"
            }`}
          >
            <Code2 className="h-3.5 w-3.5" />
            Files &amp; Editor
            {isDirty && <span className="h-1.5 w-1.5 rounded-full bg-[#D9531E]" />}
          </button>
          {isGitWorkspace && (
            <>
              <button
                type="button"
                onClick={() => setTab("diff")}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
                  tab === "diff"
                    ? "bg-[#D9531E]/20 text-white"
                    : "text-harpia-muted hover:text-white"
                }`}
              >
                <GitCompare className="h-3.5 w-3.5" />
                Diff &amp; Source Control
              </button>
              <button
                type="button"
                onClick={() => setTab("graph")}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
                  tab === "graph"
                    ? "bg-[#D9531E]/20 text-white"
                    : "text-harpia-muted hover:text-white"
                }`}
              >
                <GitCommitHorizontal className="h-3.5 w-3.5" />
                Git Graph
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setTab("search")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
              tab === "search"
                ? "bg-[#D9531E]/20 text-white"
                : "text-harpia-muted hover:text-white"
            }`}
          >
            <Search className="h-3.5 w-3.5" />
            Ripgrep Search
          </button>
        </div>

        {hostedReview &&
          tab === "diff" &&
          isSafeHttpUrl(hostedReview.createReviewUrl ?? hostedReview.webUrl) && (
            <a
              href={hostedReview.createReviewUrl ?? hostedReview.webUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-bg px-2.5 py-1 text-[11px] text-white hover:border-[#D9531E]/60"
            >
              <GitPullRequest className="h-3 w-3 text-[#D9531E]" />
              {hostedReview.provider} ({hostedReview.host}): {hostedReview.owner}/
              {hostedReview.repo}
              <ExternalLink className="h-3 w-3 text-harpia-muted" />
            </a>
          )}
      </div>

      {error && (
        <div className="mb-2 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200">
          {error}
        </div>
      )}

      {/* TAB 1: Files & Code Editor + Specialized Viewers */}
      {tab === "files" && (
        <div className="flex min-h-0 flex-1 gap-3">
          <div className="flex w-56 shrink-0 flex-col overflow-hidden rounded-lg border border-harpia-border bg-[#0B0D11]">
            <div className="flex items-center justify-between border-b border-harpia-border px-2.5 py-1.5 text-[11px]">
              <span className="truncate font-mono text-harpia-muted">
                /{currentDir || "."}
              </span>
              {currentDir && (
                <button
                  type="button"
                  onClick={() => {
                    const parent = currentDir.split("/").slice(0, -1).join("/");
                    void loadDir(parent);
                  }}
                  className="text-[10px] text-[#D9531E] hover:underline"
                >
                  ..
                </button>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-1 text-xs">
              {entries.map((entry) => (
                <button
                  key={entry.relativePath}
                  type="button"
                  onClick={() =>
                    entry.isDir
                      ? void loadDir(entry.relativePath)
                      : void openFilePath(entry.relativePath)
                  }
                  className={`flex w-full items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-white/5 ${
                    openFile?.relativePath === entry.relativePath
                      ? "bg-[#D9531E]/15 text-white"
                      : "text-harpia-text"
                  }`}
                >
                  {entry.isDir ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                  ) : (
                    <FileCode className="h-3.5 w-3.5 shrink-0 text-harpia-muted" />
                  )}
                  <span className="truncate">{entry.name}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-harpia-border bg-[#0B0D11]">
            {openFile ? (
              <>
                <div className="flex items-center justify-between border-b border-harpia-border bg-[#12151b] px-3 py-1.5 text-[11px]">
                  <div className="flex min-w-0 items-center gap-2">
                    <FileText className="h-3.5 w-3.5 text-[#D9531E]" />
                    <span className="truncate font-mono text-white">{openFile.relativePath}</span>
                    <span className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-harpia-muted">
                      {openFile.language}
                    </span>
                    {blame && blame.author && (
                      <span className="truncate text-[10px] text-harpia-muted">
                        Blame L1: {blame.author} ({blame.commitHash.slice(0, 7)})
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!openFile.isBinary && (
                      <>
                        <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-harpia-muted">
                          {draftContent.includes("\r\n") ? "CRLF" : "LF"}
                        </span>
                        <button
                          type="button"
                          title={wordWrap ? "Disable word wrap" : "Enable word wrap"}
                          aria-label="Toggle word wrap"
                          onClick={() => setWordWrap((w) => !w)}
                          className={`rounded border px-1.5 py-0.5 text-[10px] ${
                            wordWrap
                              ? "border-harpia-accent/40 text-harpia-accent"
                              : "border-harpia-border text-harpia-muted hover:text-white"
                          }`}
                        >
                          <WrapText className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title="Copy relative path"
                          aria-label="Copy relative path"
                          onClick={() => {
                            void navigator.clipboard
                              ?.writeText(openFile.relativePath)
                              .catch((err) =>
                                setError(err instanceof Error ? err.message : String(err))
                              );
                          }}
                          className="rounded border border-harpia-border px-1.5 py-0.5 text-[10px] text-harpia-muted hover:text-white"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title="Open in VS Code"
                          aria-label="Open file in VS Code"
                          onClick={() => {
                            void transport
                              .call("editor.openExternal", {
                                workspaceId,
                                editor: "code",
                                path: openFile.relativePath,
                                line: 1,
                              })
                              .catch((err) =>
                                setError(err instanceof Error ? err.message : String(err))
                              );
                          }}
                          className="inline-flex items-center gap-1 rounded border border-harpia-border px-1.5 py-0.5 text-[10px] text-harpia-muted hover:text-white"
                        >
                          <ExternalLink className="h-3 w-3" />
                          IDE
                        </button>
                      </>
                    )}
                    {(openFile.language === "markdown" ||
                      openFile.language === "csv" ||
                      openFile.language === "jupyter") && (
                      <button
                        type="button"
                        onClick={() => setPreviewMode((p) => !p)}
                        className="inline-flex items-center gap-1 rounded border border-harpia-border px-2 py-0.5 text-[10px] text-harpia-muted hover:text-white"
                      >
                        <Eye className="h-3 w-3" />
                        {previewMode ? "Raw Edit" : "Viewer"}
                      </button>
                    )}
                    {!openFile.isBinary && (
                      <button
                        type="button"
                        disabled={!isDirty || saving}
                        onClick={() => void saveOpenFile()}
                        className="inline-flex items-center gap-1 rounded bg-[#D9531E] px-2 py-0.5 text-[10px] font-medium text-white disabled:opacity-40"
                      >
                        <Save className="h-3 w-3" />
                        {saving ? "Saving..." : "Save"}
                      </button>
                    )}
                  </div>
                </div>

                {openFile.isBinary ? (
                  <div className="flex flex-1 items-center justify-center text-xs text-harpia-muted">
                    Binary file ({openFile.sizeBytes} bytes) cannot be edited as text.
                  </div>
                ) : previewMode && openFile.language === "csv" ? (
                  <div className="min-h-0 flex-1 overflow-auto p-2 text-xs">
                    <CsvGridViewer
                      content={draftContent}
                      readOnly={openFile.truncated}
                      onChange={setDraftContent}
                    />
                  </div>
                ) : previewMode && openFile.language === "jupyter" ? (
                  <div className="min-h-0 flex-1 space-y-2 overflow-auto p-3 text-xs">
                    {(parseNotebookCells(draftContent) ?? []).map((cell, idx) => (
                      <div
                        key={idx}
                        className="rounded-md border border-harpia-border bg-[#12151b] p-2.5"
                      >
                        <div className="mb-1 text-[10px] uppercase tracking-wider text-harpia-muted">
                          Cell {idx + 1} ({cell.cell_type ?? "code"})
                        </div>
                        <pre className="whitespace-pre-wrap font-mono text-[11px] text-harpia-text">
                          {Array.isArray(cell.source) ? cell.source.join("") : (cell.source ?? "")}
                        </pre>
                      </div>
                    ))}
                  </div>
                ) : previewMode && openFile.language === "markdown" ? (
                  <div className="min-h-0 flex-1 overflow-auto p-4 text-xs leading-relaxed whitespace-pre-wrap text-harpia-text">
                    {draftContent}
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
                    {!openFile.truncated ? (
                      <ConflictReviewBanner content={draftContent} onResolve={setDraftContent} />
                    ) : null}
                    {!openFile.truncated && openFile.language === "markdown" ? (
                      <RichMarkdownToolbar content={draftContent} onChange={setDraftContent} />
                    ) : null}
                    <textarea
                      value={draftContent}
                      readOnly={openFile.truncated}
                      onChange={(e) => setDraftContent(e.target.value)}
                      spellCheck={false}
                      wrap={wordWrap ? "soft" : "off"}
                      className={`min-h-0 flex-1 resize-none bg-transparent p-2 font-mono text-xs leading-relaxed text-harpia-text ${
                        wordWrap ? "whitespace-pre-wrap" : "whitespace-pre overflow-x-auto"
                      }`}
                    />
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-xs text-harpia-muted">
                Select a file from the explorer to inspect or edit.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: Diff Review & Source Control */}
      {tab === "diff" && isGitWorkspace && (
        <div className="flex min-h-0 flex-1 gap-3">
          <div className="flex w-64 shrink-0 flex-col overflow-hidden rounded-lg border border-harpia-border bg-[#0B0D11]">
            <div className="flex items-center justify-between border-b border-harpia-border px-2.5 py-1.5 text-[11px]">
              <span className="font-semibold text-white">Changes ({changedFiles.length})</span>
              <button
                type="button"
                onClick={() => void refreshGit()}
                className="rounded p-1 text-harpia-muted hover:text-white"
              >
                <RefreshCw className="h-3 w-3" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-1 text-xs">
              <button
                type="button"
                onClick={() => setSelectedDiffPath(null)}
                className={`mb-1 flex w-full items-center justify-between rounded px-2 py-1 text-left ${
                  selectedDiffPath === null
                    ? "bg-[#D9531E]/15 text-white"
                    : "text-harpia-muted hover:bg-white/5"
                }`}
              >
                <span>All changed files</span>
                <ChevronRight className="h-3 w-3" />
              </button>
              {changedFiles.map((f) => (
                <div
                  key={f.relativePath}
                  className={`flex items-center justify-between rounded px-2 py-1 ${
                    selectedDiffPath === f.relativePath
                      ? "bg-[#D9531E]/15 text-white"
                      : "text-harpia-text hover:bg-white/5"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedDiffPath(f.relativePath)}
                    className="min-w-0 flex-1 truncate text-left font-mono text-[11px]"
                  >
                    {f.relativePath}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStageToggle(f)}
                    title={f.staged && !f.unstaged ? "Unstage" : "Stage"}
                    className="ml-1 rounded p-0.5 text-harpia-muted hover:bg-white/10 hover:text-white"
                  >
                    {f.staged && !f.unstaged ? (
                      <Minus className="h-3 w-3 text-amber-400" />
                    ) : (
                      <Plus className="h-3 w-3 text-emerald-400" />
                    )}
                  </button>
                </div>
              ))}
            </div>
            <div className="border-t border-harpia-border p-2">
              <input
                type="text"
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder="Commit message..."
                className="mb-1.5 w-full rounded border border-harpia-border bg-harpia-bg px-2 py-1 text-xs text-white outline-none focus:border-[#D9531E]"
              />
              <button
                type="button"
                onClick={() => void handleCommit()}
                disabled={!commitMsg.trim()}
                className="w-full rounded bg-[#D9531E] py-1 text-xs font-medium text-white disabled:opacity-40"
              >
                Commit Staged
              </button>
            </div>
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-harpia-border bg-[#0B0D11]">
            <div className="flex items-center justify-between border-b border-harpia-border bg-[#12151b] px-3 py-1.5 text-[11px]">
              <span className="font-mono text-harpia-muted">
                {selectedDiffPath ?? "Combined Diff"}
              </span>
              <div className="flex items-center gap-1">
                {(["uncommitted", "staged", "branch"] as GitDiffMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDiffMode(m)}
                    className={`rounded px-2 py-0.5 capitalize ${
                      diffMode === m ? "bg-[#D9531E] text-white" : "text-harpia-muted hover:text-white"
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-2">
              {diffResult?.diff ? (
                <RichDiffView diffText={diffResult.diff} filePath={selectedDiffPath} />
              ) : (
                <div className="p-4 text-center font-mono text-[11px] text-harpia-muted">
                  No diff lines to display.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: Git Graph */}
      {tab === "graph" && isGitWorkspace && (
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-harpia-border bg-[#0B0D11] p-2 font-mono text-xs">
          {commits.map((c) => (
            <div
              key={c.hash}
              className="flex items-center gap-3 border-b border-harpia-border/50 px-2 py-1.5 last:border-b-0"
            >
              <span className="shrink-0 text-[#D9531E]">{c.shortHash}</span>
              <div className="min-w-0 flex-1 truncate text-white">
                {c.refs.map((r) => (
                  <span
                    key={r}
                    className="mr-1.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300"
                  >
                    {r}
                  </span>
                ))}
                {c.subject}
              </div>
              <span className="shrink-0 text-[11px] text-harpia-muted">{c.author}</span>
            </div>
          ))}
        </div>
      )}

      {/* TAB 4: Ripgrep Global Search */}
      {tab === "search" && (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
              }}
              placeholder="Search workspace with native Rust Ripgrep..."
              className="flex-1 rounded-md border border-harpia-border bg-[#0B0D11] px-3 py-1.5 text-xs text-white outline-none focus:border-[#D9531E]"
            />
            <label className="inline-flex items-center gap-1 text-xs text-harpia-muted">
              <input
                type="checkbox"
                checked={searchRegex}
                onChange={(e) => setSearchRegex(e.target.checked)}
              />
              Regex
            </label>
            <button
              type="button"
              onClick={() => void runSearch()}
              className="rounded-md bg-[#D9531E] px-3 py-1.5 text-xs font-medium text-white"
            >
              Search
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-harpia-border bg-[#0B0D11] p-2 font-mono text-xs">
            {searchResult ? (
              searchResult.matches.length > 0 ? (
                searchResult.matches.map((m, idx) => (
                  <button
                    key={`${m.relativePath}:${m.lineNumber}:${idx}`}
                    type="button"
                    onClick={() => void openFilePath(m.relativePath)}
                    className="flex w-full items-baseline gap-2 rounded px-2 py-1 text-left hover:bg-white/5"
                  >
                    <span className="shrink-0 text-[#D9531E]">
                      {m.relativePath}:{m.lineNumber}
                    </span>
                    <span className="truncate text-harpia-text">{m.lineText}</span>
                  </button>
                ))
              ) : (
                <div className="p-4 text-center text-harpia-muted">No matches found.</div>
              )
            ) : (
              <div className="p-4 text-center text-harpia-muted">
                Enter a query and press Enter to search.
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
