import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Columns2,
  Copy,
  GitMerge,
  MessageSquarePlus,
  Rows2,
  X,
} from "lucide-react";

export interface RichDiffViewProps {
  diffText: string;
  filePath?: string | null;
}

interface DiffLine {
  lineIndex: number;
  kind: "meta" | "hunk" | "add" | "del" | "ctx";
  text: string;
  oldNum: number | null;
  newNum: number | null;
}

function parseUnifiedDiff(diffText: string): DiffLine[] {
  const lines = diffText.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const out: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    if (raw.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      out.push({ lineIndex: i, kind: "hunk", text: raw, oldNum: null, newNum: null });
    } else if (
      raw.startsWith("diff --git") ||
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("\\ No newline") ||
      raw.startsWith("new file mode") ||
      raw.startsWith("deleted file mode") ||
      raw.startsWith("rename from ") ||
      raw.startsWith("rename to ") ||
      raw.startsWith("Binary files ")
    ) {
      out.push({ lineIndex: i, kind: "meta", text: raw, oldNum: null, newNum: null });
    } else if (raw.startsWith("+")) {
      out.push({ lineIndex: i, kind: "add", text: raw.slice(1), oldNum: null, newNum: newLine++ });
    } else if (raw.startsWith("-")) {
      out.push({ lineIndex: i, kind: "del", text: raw.slice(1), oldNum: oldLine++, newNum: null });
    } else {
      const content = raw.startsWith(" ") ? raw.slice(1) : raw;
      out.push({ lineIndex: i, kind: "ctx", text: content, oldNum: oldLine++, newNum: newLine++ });
    }
  }
  return out;
}

export function RichDiffView({ diffText, filePath }: RichDiffViewProps) {
  const [mode, setMode] = useState<"side-by-side" | "unified">("side-by-side");
  const [collapseContext, setCollapseContext] = useState(false);
  const [notesByLine, setNotesByLine] = useState<Record<number, string>>({});
  const [editingLineIdx, setEditingLineIdx] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [copiedNotes, setCopiedNotes] = useState(false);

  useEffect(() => {
    setNotesByLine({});
    setEditingLineIdx(null);
    setNoteDraft("");
    setCopiedNotes(false);
  }, [diffText, filePath]);

  const parsed = useMemo(() => parseUnifiedDiff(diffText), [diffText]);
  const visible = useMemo(() => {
    if (!collapseContext) return parsed;
    return parsed.filter((l) => l.kind !== "ctx");
  }, [parsed, collapseContext]);

  const noteEntries = Object.entries(notesByLine).filter(([, v]) => v.trim().length > 0);

  const copyReviewNotes = async () => {
    const md = noteEntries
      .map(([idx, note]) => {
        const line = parsed[Number(idx)];
        const loc = line?.newNum ?? line?.oldNum ?? Number(idx) + 1;
        return `- \`${filePath ?? "diff"}:${loc}\`: ${note}`;
      })
      .join("\n");
    try {
      await navigator.clipboard.writeText(md);
      setCopiedNotes(true);
      window.setTimeout(() => setCopiedNotes(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-harpia-border bg-harpia-bg px-3 py-1.5 text-xs">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setMode("side-by-side")}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] ${
              mode === "side-by-side"
                ? "bg-harpia-accent/20 text-harpia-text ring-1 ring-harpia-accent/40"
                : "text-harpia-muted hover:text-harpia-text"
            }`}
          >
            <Columns2 className="h-3 w-3" />
            Side-by-Side
          </button>
          <button
            type="button"
            onClick={() => setMode("unified")}
            className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] ${
              mode === "unified"
                ? "bg-harpia-accent/20 text-harpia-text ring-1 ring-harpia-accent/40"
                : "text-harpia-muted hover:text-harpia-text"
            }`}
          >
            <Rows2 className="h-3 w-3" />
            Unified
          </button>
          <label className="ml-2 flex cursor-pointer items-center gap-1.5 text-[11px] text-harpia-muted">
            <input
              type="checkbox"
              checked={collapseContext}
              onChange={(e) => setCollapseContext(e.target.checked)}
              className="accent-[#D9531E]"
            />
            Hide unchanged
          </label>
        </div>

        {noteEntries.length > 0 ? (
          <button
            type="button"
            onClick={() => void copyReviewNotes()}
            className="inline-flex items-center gap-1 rounded border border-harpia-border bg-harpia-elevated px-2 py-1 text-[11px] text-harpia-text hover:border-harpia-accent/60"
          >
            {copiedNotes ? (
              <Check className="h-3 w-3 text-emerald-400" />
            ) : (
              <Copy className="h-3 w-3 text-harpia-accent" />
            )}
            {copiedNotes ? "Copied notes" : `Copy ${noteEntries.length} review note(s)`}
          </button>
        ) : null}
      </div>

      <div className="max-h-[420px] overflow-auto rounded-lg border border-harpia-border bg-[#0b0d11] font-mono text-[11px]">
        {visible.length === 0 ? (
          <div className="p-6 text-center text-harpia-muted">No diff lines to display.</div>
        ) : (
          visible.map((line) => {
            const idx = line.lineIndex;
            const bg =
              line.kind === "add"
                ? "bg-emerald-500/12 text-emerald-200"
                : line.kind === "del"
                  ? "bg-red-500/12 text-red-200"
                  : line.kind === "hunk"
                    ? "bg-sky-500/10 text-sky-300"
                    : line.kind === "meta"
                      ? "bg-harpia-surface text-harpia-muted"
                      : "text-harpia-text/85";

            return (
              <div key={idx} className="border-b border-harpia-border/40 last:border-b-0">
                {mode === "side-by-side" && (line.kind === "add" || line.kind === "del" || line.kind === "ctx") ? (
                  <div className="grid grid-cols-2 divide-x divide-harpia-border/50">
                    <div
                      className={`flex items-start gap-2 px-2 py-0.5 ${
                        line.kind === "del" ? "bg-red-500/12 text-red-200" : "text-harpia-muted"
                      }`}
                    >
                      <span className="harpia-tabular w-8 shrink-0 text-right opacity-50">
                        {line.oldNum ?? ""}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                        {line.kind === "add" ? "" : line.text}
                      </span>
                    </div>
                    <div
                      className={`group flex items-start gap-2 px-2 py-0.5 ${
                        line.kind === "add" ? "bg-emerald-500/12 text-emerald-200" : "text-harpia-text/85"
                      }`}
                    >
                      <span className="harpia-tabular w-8 shrink-0 text-right opacity-50">
                        {line.newNum ?? ""}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                        {line.kind === "del" ? "" : line.text}
                      </span>
                      <button
                        type="button"
                        aria-label="Add review annotation"
                        onClick={() => {
                          setEditingLineIdx(idx);
                          setNoteDraft(notesByLine[idx] ?? "");
                        }}
                        className="shrink-0 rounded p-0.5 text-harpia-muted opacity-0 hover:text-harpia-accent group-hover:opacity-100 focus-visible:opacity-100"
                      >
                        <MessageSquarePlus className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className={`group flex items-start gap-2 px-2 py-0.5 ${bg}`}>
                    <span className="harpia-tabular w-8 shrink-0 text-right opacity-50">
                      {line.oldNum ?? ""}
                    </span>
                    <span className="harpia-tabular w-8 shrink-0 text-right opacity-50">
                      {line.newNum ?? ""}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                      {line.kind === "add" ? `+${line.text}` : line.kind === "del" ? `-${line.text}` : line.text}
                    </span>
                    <button
                      type="button"
                      aria-label="Add review annotation"
                      onClick={() => {
                        setEditingLineIdx(idx);
                        setNoteDraft(notesByLine[idx] ?? "");
                      }}
                      className="shrink-0 rounded p-0.5 text-harpia-muted opacity-0 hover:text-harpia-accent group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <MessageSquarePlus className="h-3 w-3" />
                    </button>
                  </div>
                )}

                {notesByLine[idx] && editingLineIdx !== idx ? (
                  <div className="flex items-center justify-between gap-2 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-200">
                    <span>Note: {notesByLine[idx]}</span>
                    <button
                      type="button"
                      aria-label="Remove note"
                      onClick={() =>
                        setNotesByLine((prev) => {
                          const next = { ...prev };
                          delete next[idx];
                          return next;
                        })
                      }
                      className="rounded p-0.5 hover:bg-amber-500/20"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : null}

                {editingLineIdx === idx ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setNotesByLine((prev) => ({ ...prev, [idx]: noteDraft.trim() }));
                      setEditingLineIdx(null);
                    }}
                    className="flex items-center gap-2 bg-harpia-surface px-3 py-1.5"
                  >
                    <input
                      type="text"
                      value={noteDraft}
                      onChange={(e) => setNoteDraft(e.target.value)}
                      placeholder="Add inline review note..."
                      aria-label="Inline review note"
                      className="flex-1 rounded border border-harpia-border bg-harpia-bg px-2 py-1 text-xs text-harpia-text"
                    />
                    <button
                      type="submit"
                      className="rounded bg-harpia-accent px-2 py-1 text-[11px] font-semibold text-white"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingLineIdx(null)}
                      className="rounded border border-harpia-border px-2 py-1 text-[11px] text-harpia-muted"
                    >
                      Cancel
                    </button>
                  </form>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export interface ConflictBlock {
  oursLabel: string;
  theirsLabel: string;
  ours: string;
  theirs: string;
  startIndex: number;
  endIndex: number;
}

export function extractConflictBlocks(content: string): ConflictBlock[] {
  const blocks: ConflictBlock[] = [];
  // Supports both LF & CRLF, anchored to line starts, and handles diff3/zdiff3 `|||||||` base section
  const regex =
    /^<<<<<<< ([^\r\n]*)\r?\n([\s\S]*?)(?:^\|\|\|\|\|\|\| [^\r\n]*\r?\n[\s\S]*?)?^=======\r?\n([\s\S]*?)^>>>>>>> ([^\r\n]*)(?:\r?\n|$)/gm;
  let match: RegExpExecArray | null = regex.exec(content);
  while (match) {
    blocks.push({
      oursLabel: match[1] ?? "OURS",
      ours: match[2] ?? "",
      theirs: match[3] ?? "",
      theirsLabel: match[4] ?? "THEIRS",
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    });
    match = regex.exec(content);
  }
  return blocks;
}

export function ConflictReviewBanner({
  content,
  onResolve,
}: {
  content: string;
  onResolve: (nextContent: string) => void;
}) {
  const blocks = useMemo(() => extractConflictBlocks(content), [content]);
  if (blocks.length === 0) return null;

  const resolveFirst = (choice: "ours" | "theirs" | "both") => {
    const first = blocks[0];
    if (!first) return;
    const replacement =
      choice === "ours"
        ? first.ours
        : choice === "theirs"
          ? first.theirs
          : `${first.ours}${first.theirs}`;
    const next = `${content.slice(0, first.startIndex)}${replacement}${content.slice(first.endIndex)}`;
    onResolve(next);
  };

  return (
    <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-amber-200">
          <GitMerge className="h-4 w-4 text-amber-400" />
          <span>{blocks.length} merge conflict block(s) detected</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => resolveFirst("ours")}
            className="rounded bg-harpia-accent px-2 py-1 text-[11px] font-semibold text-white hover:bg-harpia-accent-hover"
          >
            Accept Ours ({blocks[0]?.oursLabel})
          </button>
          <button
            type="button"
            onClick={() => resolveFirst("theirs")}
            className="rounded border border-harpia-border bg-harpia-elevated px-2 py-1 text-[11px] text-harpia-text hover:border-harpia-accent/60"
          >
            Accept Theirs ({blocks[0]?.theirsLabel})
          </button>
          <button
            type="button"
            onClick={() => resolveFirst("both")}
            className="rounded border border-harpia-border bg-harpia-bg px-2 py-1 text-[11px] text-harpia-muted hover:text-harpia-text"
          >
            Accept Both
          </button>
        </div>
      </div>
    </div>
  );
}
