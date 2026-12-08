import { useMemo, useState } from "react";
import {
  Bold,
  CheckSquare,
  Code,
  Heading2,
  Italic,
  List,
  Plus,
  Table,
  ZoomIn,
  ZoomOut,
  RotateCcw,
} from "lucide-react";

export function RichMarkdownToolbar({
  content,
  onChange,
}: {
  content: string;
  onChange: (next: string) => void;
}) {
  const [slashOpen, setSlashOpen] = useState(false);

  const insertSnippet = (snippet: string) => {
    const sep = content.endsWith("\n") || content.length === 0 ? "" : "\n";
    onChange(`${content}${sep}${snippet}`);
    setSlashOpen(false);
  };

  return (
    <div className="relative flex flex-wrap items-center gap-1 rounded-md border border-harpia-border bg-harpia-bg px-2 py-1 text-xs">
      <button
        type="button"
        title="Heading 2"
        aria-label="Insert Heading 2"
        onClick={() => insertSnippet("## Heading\n")}
        className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
      >
        <Heading2 className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Bold"
        aria-label="Insert bold text"
        onClick={() => insertSnippet("**bold text**")}
        className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
      >
        <Bold className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Italic"
        aria-label="Insert italic text"
        onClick={() => insertSnippet("*italic text*")}
        className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
      >
        <Italic className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Code Block"
        aria-label="Insert code block"
        onClick={() => insertSnippet("```ts\n// code\n```\n")}
        className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
      >
        <Code className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Task List"
        aria-label="Insert task list"
        onClick={() => insertSnippet("- [ ] Task item\n")}
        className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
      >
        <CheckSquare className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Table"
        aria-label="Insert Markdown table"
        onClick={() =>
          insertSnippet("| Column A | Column B |\n| --- | --- |\n| Value 1 | Value 2 |\n")
        }
        className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
      >
        <Table className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title="Slash Command Menu"
        onClick={() => setSlashOpen((prev) => !prev)}
        className="ml-auto inline-flex items-center gap-1 rounded border border-harpia-border bg-harpia-surface px-2 py-0.5 font-mono text-[11px] text-harpia-muted hover:text-harpia-text"
      >
        <List className="h-3 w-3" />
        / Blocks
      </button>

      {slashOpen ? (
        <div className="harpia-modal-surface absolute top-9 right-0 z-20 w-52 rounded-lg border border-harpia-border bg-harpia-surface p-1.5 shadow-xl">
          {[
            { label: "Collapsible <details>", snippet: "<details>\n<summary>Details</summary>\n\nContent\n</details>\n" },
            { label: "Mermaid Flowchart", snippet: "```mermaid\nflowchart LR\n  A --> B\n```\n" },
            { label: "Callout Note", snippet: "> [!NOTE]\n> Important context here.\n" },
          ].map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => insertSnippet(item.snippet)}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-harpia-text hover:bg-harpia-elevated"
            >
              <Plus className="h-3 w-3 text-harpia-accent" />
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const tabs = (firstLine.match(/\t/g) ?? []).length;
  const commas = (firstLine.match(/,/g) ?? []).length;
  const semis = (firstLine.match(/;/g) ?? []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return "\t";
  if (semis > commas) return ";";
  return ",";
}

function parseCsvRows(text: string, delim: string): string[][] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => {
      const cells: string[] = [];
      let cur = "";
      let inQuotes = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            cur += '"';
            i += 1;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === delim && !inQuotes) {
          cells.push(cur);
          cur = "";
        } else {
          cur += ch;
        }
      }
      cells.push(cur);
      return cells;
    });
}

function serializeCsvRows(rows: string[][], delim: string): string {
  return rows
    .map((row) =>
      row
        .map((cell) =>
          cell.includes(delim) || /[",\n\r]/.test(cell)
            ? `"${cell.replaceAll('"', '""')}"`
            : cell
        )
        .join(delim)
    )
    .join("\n");
}

export function CsvGridViewer({
  content,
  readOnly = false,
  onChange,
}: {
  content: string;
  readOnly?: boolean;
  onChange: (next: string) => void;
}) {
  const delim = useMemo(() => detectDelimiter(content), [content]);
  const allRows = useMemo(() => parseCsvRows(content, delim), [content, delim]);
  const visibleRows = useMemo(() => allRows.slice(0, 200), [allRows]);

  if (allRows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-harpia-border p-6 text-center text-xs text-harpia-muted">
        Empty CSV file.
      </div>
    );
  }

  const updateCell = (rIdx: number, cIdx: number, value: string) => {
    if (readOnly) return;
    // Update within allRows so rows beyond the 200-row display window are NEVER truncated
    const next = allRows.map((r, ri) =>
      ri === rIdx ? r.map((c, ci) => (ci === cIdx ? value : c)) : r
    );
    onChange(serializeCsvRows(next, delim));
  };

  return (
    <div className="flex flex-col gap-1.5">
      {allRows.length > 200 ? (
        <div className="rounded border border-harpia-border bg-harpia-surface px-2.5 py-1 text-[11px] text-harpia-muted">
          Showing first 200 of {allRows.length} rows (all rows preserved on save).
        </div>
      ) : null}
      <div className="max-h-[420px] overflow-auto rounded-lg border border-harpia-border bg-harpia-bg">
        <table className="w-full border-collapse font-mono text-xs">
          <tbody>
            {visibleRows.map((row, rIdx) => (
              <tr
                key={rIdx}
                className={
                  rIdx === 0 ? "bg-harpia-surface font-semibold" : "border-t border-harpia-border/60"
                }
              >
                {row.map((cell, cIdx) => (
                  <td key={cIdx} className="border-r border-harpia-border/50 p-0 last:border-r-0">
                    <input
                      type="text"
                      readOnly={readOnly}
                      value={cell}
                      aria-label={`Row ${rIdx + 1} Column ${cIdx + 1}`}
                      onChange={(e) => updateCell(rIdx, cIdx, e.target.value)}
                      className="w-full min-w-[96px] bg-transparent px-2 py-1 text-xs text-harpia-text"
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ImagePreviewPanel({ src, alt }: { src: string; alt: string }) {
  const [zoom, setZoom] = useState(1);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-harpia-border bg-harpia-bg p-3">
      <div className="flex items-center justify-between text-xs text-harpia-muted">
        <span className="truncate font-mono">{alt}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))))}
            className="rounded border border-harpia-border bg-harpia-surface p-1 hover:text-harpia-text"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="harpia-tabular w-12 text-center font-mono text-[11px]">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
            className="rounded border border-harpia-border bg-harpia-surface p-1 hover:text-harpia-text"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Reset zoom"
            onClick={() => setZoom(1)}
            className="rounded border border-harpia-border bg-harpia-surface p-1 hover:text-harpia-text"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="max-h-[360px] overflow-auto rounded bg-[#0b0d11] p-4">
        <div className="inline-block">
          <img
            src={src}
            alt={alt}
            style={{ transform: `scale(${zoom})` }}
            className="max-w-full origin-top-left"
          />
        </div>
      </div>
    </div>
  );
}
