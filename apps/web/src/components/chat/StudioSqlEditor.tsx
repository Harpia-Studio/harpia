import type { DbTableSpec } from "@harpia/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon, Wand2Icon } from "lucide-react";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { StudioTooltip } from "../collab/StudioTooltip";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  getSqlCompletions,
  tokenizeSql,
  type SqlCompletionItem,
  type SqlCompletionResult,
  type SqlTokenKind,
} from "./sqlAutocomplete";

const TOKEN_CLASSES: Record<SqlTokenKind, string> = {
  plain: "text-foreground/85",
  keyword: "font-semibold text-primary",
  type: "text-info",
  ident: "text-foreground",
  string: "text-success",
  number: "text-warning",
  comment: "italic text-muted-foreground/70",
};

const KIND_BADGE_LABEL: Record<SqlCompletionItem["kind"], string> = {
  keyword: "KW",
  type: "TYPE",
  table: "TBL",
  column: "COL",
  snippet: "SNIP",
};

const AUTO_CLOSE_PAIRS: Record<string, string> = {
  "(": ")",
  '"': '"',
  "'": "'",
};

function renderHighlightedTokens(source: string): ReadonlyArray<ReactNode> {
  const tokens = tokenizeSql(source);
  return tokens.map((token) =>
    token.kind === "plain" ? (
      token.text
    ) : (
      <span key={token.start} className={TOKEN_CLASSES[token.kind]}>
        {token.text}
      </span>
    ),
  );
}

export function StudioSqlEditor(props: {
  readonly value: string;
  readonly onChange: (nextValue: string) => void;
  readonly onFormat?: (() => void) | undefined;
  readonly canFormat?: boolean | undefined;
  readonly tables: ReadonlyArray<DbTableSpec>;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly sqlError: string | null;
}) {
  const gt = useGT();
  const {
    value,
    onChange,
    onFormat,
    canFormat = false,
    tables,
    placeholder,
    ariaLabel,
    sqlError,
  } = props;

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });
  const [completion, setCompletion] = useState<SqlCompletionResult | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [autoFormatOnBlur, setAutoFormatOnBlur] = useState(true);

  const lineCount = Math.max(1, value.split("\n").length);

  const syncScroll = (el: HTMLTextAreaElement) => {
    if (preRef.current) {
      preRef.current.scrollTop = el.scrollTop;
      preRef.current.scrollLeft = el.scrollLeft;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = el.scrollTop;
    }
  };

  const updateCursorPositionOnly = (el: HTMLTextAreaElement) => {
    const start = el.selectionStart;
    const preceding = el.value.slice(0, start).split("\n");
    setCursorPos({ line: preceding.length, col: (preceding.at(-1)?.length ?? 0) + 1 });
  };

  const updateCursorMeta = (el: HTMLTextAreaElement) => {
    const start = el.selectionStart;
    const preceding = el.value.slice(0, start).split("\n");
    setCursorPos({ line: preceding.length, col: (preceding.at(-1)?.length ?? 0) + 1 });
    const lineText = preceding.at(-1) ?? "";
    const shouldSuggest =
      /[A-Za-z0-9_"]$/.test(lineText) ||
      /\(\s*$/.test(lineText) ||
      /(?:REFERENCES|ALTER\s+TABLE|DROP\s+TABLE)\s+$/i.test(lineText) ||
      /^\s*(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+$/.test(lineText);
    if (!shouldSuggest) {
      setCompletion(null);
      return;
    }
    const next = getSqlCompletions(el.value, start, tables);
    setCompletion(next);
    setSelectedIdx(0);
  };

  const insertWithUndo = (
    el: HTMLTextAreaElement,
    replacement: string,
    selStart?: number,
    selEnd?: number,
    cursorAfter?: number,
  ) => {
    const start = selStart ?? el.selectionStart;
    const end = selEnd ?? el.selectionEnd;
    el.focus();
    el.setSelectionRange(start, end);
    if (!document.execCommand("insertText", false, replacement)) {
      el.setRangeText(replacement, start, end, "end");
    }
    const nextCursor = cursorAfter ?? start + replacement.length;
    el.setSelectionRange(nextCursor, nextCursor);
    onChange(el.value);
    syncScroll(el);
    const preceding = el.value.slice(0, nextCursor).split("\n");
    setCursorPos({ line: preceding.length, col: (preceding.at(-1)?.length ?? 0) + 1 });
  };

  const acceptCompletion = (item: SqlCompletionItem) => {
    const el = textareaRef.current;
    if (!el || !completion) return;
    const cursorAfter =
      item.cursorOffset !== undefined
        ? completion.replaceStart + item.cursorOffset
        : completion.replaceStart + item.insertText.length;
    insertWithUndo(
      el,
      item.insertText,
      completion.replaceStart,
      completion.replaceEnd,
      cursorAfter,
    );
    setCompletion(null);
  };

  const insertQuickSnippet = (kind: "table" | "fk") => {
    const el = textareaRef.current;
    if (!el) return;
    const prefix =
      value.trim().length > 0
        ? value.endsWith("\n\n")
          ? ""
          : value.endsWith("\n")
            ? "\n"
            : "\n\n"
        : "";
    if (kind === "table") {
      let idx = 1;
      while (tables.some((t) => t.name.toLowerCase() === `table_${idx}`)) idx += 1;
      const name = `table_${idx}`;
      const snippet = `${prefix}CREATE TABLE "${name}" (\n  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  "created_at" timestamptz NOT NULL DEFAULT now()\n);`;
      const pos = value.length;
      insertWithUndo(el, snippet, pos, pos, pos + prefix.length + 14);
      setCompletion(null);
      return;
    }
    const first = tables[0]?.name ?? "users";
    const second = tables[1]?.name ?? first;
    const snippet = `${prefix}ALTER TABLE "${second}" ADD CONSTRAINT "fk_${second}_${first}" FOREIGN KEY ("${first}_id") REFERENCES "${first}"("id");`;
    const pos = value.length;
    insertWithUndo(el, snippet, pos, pos);
    setCompletion(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const el = event.currentTarget;

    // Shift+Alt+F or Ctrl/Cmd+Shift+F -> format SQL
    if (
      (event.shiftKey && event.altKey && event.key.toLowerCase() === "f") ||
      ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "f")
    ) {
      event.preventDefault();
      if (canFormat && onFormat) onFormat();
      return;
    }

    // Ctrl+Space -> open contextual autocomplete manually
    if (event.ctrlKey && event.code === "Space") {
      event.preventDefault();
      const next = getSqlCompletions(el.value, el.selectionStart, tables);
      setCompletion(next);
      setSelectedIdx(0);
      return;
    }

    // Autocomplete popup keyboard navigation
    if (completion && completion.items.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIdx((i) => (i + 1) % completion.items.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIdx((i) => (i - 1 + completion.items.length) % completion.items.length);
        return;
      }
      if (event.key === "Tab" || event.key === "Enter") {
        const picked = completion.items[selectedIdx] ?? completion.items[0];
        if (picked) {
          event.preventDefault();
          acceptCompletion(picked);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setCompletion(null);
        return;
      }
    }

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    // Smart Tab / Shift+Tab indentation
    if (event.key === "Tab") {
      event.preventDefault();
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const lineStart = start === 0 ? 0 : el.value.lastIndexOf("\n", start - 1) + 1;
      if (start === end && !event.shiftKey) {
        insertWithUndo(el, "  ");
      } else if (start === end) {
        const indent = el.value.slice(lineStart).match(/^(?: {1,2}|\t)/)?.[0] ?? "";
        if (!indent) return;
        insertWithUndo(
          el,
          "",
          lineStart,
          lineStart + indent.length,
          Math.max(lineStart, start - indent.length),
        );
      } else {
        const blockEnd = end > start && el.value[end - 1] === "\n" ? end - 1 : end;
        const selected = el.value.slice(lineStart, blockEnd);
        const replacement = selected
          .split("\n")
          .map((line) => (event.shiftKey ? line.replace(/^(?: {1,2}|\t)/, "") : `  ${line}`))
          .join("\n");
        insertWithUndo(el, replacement, lineStart, blockEnd);
        el.setSelectionRange(lineStart, lineStart + replacement.length);
      }
      return;
    }

    // Smart Enter: preserve indentation and auto-indent inside "("
    if (event.key === "Enter" && el.selectionStart === el.selectionEnd) {
      const pos = el.selectionStart;
      const beforeLine = el.value.slice(0, pos).split("\n").at(-1) ?? "";
      const indent = beforeLine.match(/^[\t ]*/)?.[0] ?? "";
      const opensParen = beforeLine.trimEnd().endsWith("(");
      const closesParenRightAfter = el.value[pos] === ")";
      event.preventDefault();
      if (opensParen && closesParenRightAfter) {
        const inserted = `\n${indent}  \n${indent}`;
        insertWithUndo(el, inserted, pos, pos, pos + indent.length + 3);
      } else {
        insertWithUndo(el, `\n${indent}${opensParen ? "  " : ""}`);
      }
      return;
    }

    // Skip over matching closing character
    if (
      (event.key === ")" || event.key === '"' || event.key === "'") &&
      el.selectionStart === el.selectionEnd &&
      el.value[el.selectionStart] === event.key
    ) {
      event.preventDefault();
      const nextPos = el.selectionStart + 1;
      el.setSelectionRange(nextPos, nextPos);
      return;
    }

    // Auto-close pairs: (), "", ''
    const closing = AUTO_CLOSE_PAIRS[event.key];
    if (closing) {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const selected = el.value.slice(start, end);
      event.preventDefault();
      if (selected.length > 0) {
        insertWithUndo(el, `${event.key}${selected}${closing}`, start, end, end + 1);
      } else {
        insertWithUndo(el, `${event.key}${closing}`, start, end, start + 1);
      }
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-code focus-within:border-primary/60">
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Line number gutter */}
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="w-10 shrink-0 select-none overflow-hidden border-r border-border/60 bg-muted/20 py-3 pr-2 text-right font-mono text-xs leading-5 tabular-nums text-muted-foreground/55"
        >
          {Array.from({ length: lineCount }, (_, i) => (
            <div key={i + 1}>{i + 1}</div>
          ))}
        </div>

        {/* Highlighted overlay + transparent editable textarea */}
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
          <pre
            ref={preRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 m-0 overflow-hidden whitespace-pre p-3 font-mono text-xs leading-5"
          >
            {value ? (
              renderHighlightedTokens(value)
            ) : (
              <span className="text-muted-foreground/50">{placeholder}</span>
            )}
            {"\n"}
          </pre>

          <textarea
            ref={textareaRef}
            value={value}
            onChange={(event) => {
              onChange(event.currentTarget.value);
              syncScroll(event.currentTarget);
              updateCursorMeta(event.currentTarget);
            }}
            onScroll={(event) => syncScroll(event.currentTarget)}
            onSelect={(event) => updateCursorPositionOnly(event.currentTarget)}
            onMouseDown={() => setCompletion(null)}
            onKeyDown={handleKeyDown}
            onBlur={() => {
              // Delay closing completion slightly so clicking a suggestion item registers first.
              setTimeout(() => setCompletion(null), 120);
              if (autoFormatOnBlur && canFormat && !sqlError && onFormat) {
                onFormat();
              }
            }}
            aria-label={ariaLabel}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            wrap="off"
            className="relative z-10 block h-full w-full resize-none overflow-auto whitespace-pre bg-transparent p-3 font-mono text-xs leading-5 text-transparent caret-foreground outline-none selection:bg-primary/25"
          />
        </div>

        {/* Contextual Autocomplete Popup (anchored above footer so it never covers buttons) */}
        {completion && completion.items.length > 0 ? (
          <div
            role="listbox"
            aria-label={gt`SQL suggestions`}
            className="absolute right-2 bottom-2 left-12 z-30 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg transition-[opacity,transform] duration-100 ease-out starting:translate-y-1 starting:opacity-0"
          >
            <div className="mb-0.5 flex items-center justify-between px-2 py-0.5 text-3xs text-muted-foreground">
              <span className="font-medium uppercase tracking-wider">
                <T>Suggestions</T>
              </span>
              <span className="font-mono">
                <T>Tab / Enter · Esc</T>
              </span>
            </div>
            {completion.items.slice(0, 8).map((item, idx) => (
              <button
                key={`${item.kind}-${item.label}`}
                type="button"
                role="option"
                aria-selected={idx === selectedIdx}
                onMouseDown={(ev) => {
                  ev.preventDefault();
                  acceptCompletion(item);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors duration-75 ${
                  idx === selectedIdx
                    ? "bg-primary/15 text-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Badge variant="outline" size="sm">
                    {KIND_BADGE_LABEL[item.kind]}
                  </Badge>
                  <span className="truncate font-mono font-medium text-foreground">
                    {item.label}
                  </span>
                </span>
                <span className="shrink-0 truncate text-3xs text-muted-foreground">
                  {item.detail}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Smart Editor Footer: Quick Snippets + Auto-format + Cursor Position */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t border-border/70 bg-muted/20 px-2.5 py-1 text-3xs text-muted-foreground">
        <div className="flex items-center gap-1">
          <StudioTooltip text={gt`Insert a new CREATE TABLE template at the end`} side="top">
            <Button size="xs" variant="ghost" onClick={() => insertQuickSnippet("table")}>
              <PlusIcon className="size-3" />
              <T>Table</T>
            </Button>
          </StudioTooltip>
          <StudioTooltip text={gt`Insert an ALTER TABLE FOREIGN KEY template`} side="top">
            <Button size="xs" variant="ghost" onClick={() => insertQuickSnippet("fk")}>
              <PlusIcon className="size-3" />
              <T>FK</T>
            </Button>
          </StudioTooltip>
          <StudioTooltip
            text={gt`Automatically clean up SQL formatting when you leave the editor`}
            side="top"
          >
            <Button
              size="xs"
              variant={autoFormatOnBlur ? "secondary" : "ghost"}
              onClick={() => setAutoFormatOnBlur((v) => !v)}
            >
              <Wand2Icon className="size-3" />
              <T>Auto-format</T>
            </Button>
          </StudioTooltip>
        </div>

        <div className="flex items-center gap-2 font-mono">
          <span className="hidden sm:inline">
            <T>Ctrl+Space · ⇧⌥F</T>
          </span>
          <span className="tabular-nums">{gt`Ln ${cursorPos.line}, Col ${cursorPos.col}`}</span>
        </div>
      </div>
    </div>
  );
}
