import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|@[a-zA-Z0-9._-]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const tok = match[0];
    key += 1;
    if (tok.startsWith("`") && tok.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="rounded bg-[var(--muted)] px-1 py-0.5 font-mono text-[11px] text-[var(--color-harpia-accent)]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    } else if (tok.startsWith("**") && tok.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-[var(--foreground)]">
          {tok.slice(2, -2)}
        </strong>
      );
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic">
          {tok.slice(1, -1)}
        </em>
      );
    } else if (tok.startsWith("~~") && tok.endsWith("~~")) {
      nodes.push(
        <del key={key} className="opacity-70">
          {tok.slice(2, -2)}
        </del>
      );
    } else if (tok.startsWith("[") && match[2] && match[3]) {
      nodes.push(
        <a
          key={key}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[var(--color-harpia-accent)] underline underline-offset-2 hover:opacity-80"
        >
          {match[2]}
        </a>
      );
    } else if (tok.startsWith("@")) {
      nodes.push(
        <span
          key={key}
          className="rounded bg-[var(--color-harpia-accent)]/15 px-1 py-0.5 font-mono text-[11px] text-[var(--color-harpia-accent)]"
        >
          {tok}
        </span>
      );
    } else {
      nodes.push(tok);
    }
    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--app-canvas)]">
      <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--tab-bar)] px-2.5 py-1 text-[10px] text-[var(--muted-foreground)]">
        <span className="font-mono uppercase">{language || "text"}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[11px] leading-relaxed text-[var(--foreground)]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const CALLOUT_STYLES: Record<string, { label: string; border: string; bg: string }> = {
  NOTE: { label: "Note", border: "border-sky-500/40", bg: "bg-sky-500/10" },
  TIP: { label: "Tip", border: "border-emerald-500/40", bg: "bg-emerald-500/10" },
  IMPORTANT: { label: "Important", border: "border-purple-500/40", bg: "bg-purple-500/10" },
  WARNING: { label: "Warning", border: "border-amber-500/40", bg: "bg-amber-500/10" },
  CAUTION: { label: "Caution", border: "border-red-500/40", bg: "bg-red-500/10" },
};

export function CommentMarkdown({ content, className = "" }: { content: string; className?: string }) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (line.trim().startsWith("```")) {
      const lang = line.trim().slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blockKey += 1;
      blocks.push(<CodeBlock key={blockKey} language={lang} code={codeLines.join("\n")} />);
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 1;
      const text = headingMatch[2] ?? "";
      blockKey += 1;
      const sizeClass =
        level === 1
          ? "text-base font-bold mt-3 mb-1.5"
          : level === 2
            ? "text-sm font-semibold mt-2.5 mb-1"
            : "text-xs font-semibold mt-2 mb-1";
      blocks.push(
        <div key={blockKey} className={`${sizeClass} text-[var(--foreground)]`}>
          {renderInline(text)}
        </div>
      );
      i += 1;
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
        quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i += 1;
      }
      const first = quoteLines[0]?.trim() ?? "";
      const calloutMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/.exec(first);
      blockKey += 1;
      if (calloutMatch && calloutMatch[1]) {
        const style = CALLOUT_STYLES[calloutMatch[1]] ?? {
          label: "Note",
          border: "border-sky-500/40",
          bg: "bg-sky-500/10",
        };
        blocks.push(
          <div
            key={blockKey}
            className={`my-2 rounded-lg border-l-2 ${style.border} ${style.bg} px-3 py-2 text-xs`}
          >
            <div className="mb-1 text-[10px] font-bold uppercase tracking-wider">{style.label}</div>
            <div className="space-y-1">{quoteLines.slice(1).map((ql, idx) => <p key={idx}>{renderInline(ql)}</p>)}</div>
          </div>
        );
      } else {
        blocks.push(
          <blockquote
            key={blockKey}
            className="my-2 border-l-2 border-[var(--border)] pl-3 text-xs text-[var(--muted-foreground)]"
          >
            {quoteLines.map((ql, idx) => (
              <p key={idx}>{renderInline(ql)}</p>
            ))}
          </blockquote>
        );
      }
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      blockKey += 1;
      blocks.push(
        <ul key={blockKey} className="my-1.5 list-disc space-y-1 pl-5 text-xs">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it)}</li>
          ))}
        </ul>
      );
      continue;
    }

    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    blockKey += 1;
    blocks.push(
      <p key={blockKey} className="my-1 text-xs leading-relaxed text-[var(--foreground)]">
        {renderInline(line)}
      </p>
    );
    i += 1;
  }

  return <div className={`space-y-1 ${className}`}>{blocks}</div>;
}
