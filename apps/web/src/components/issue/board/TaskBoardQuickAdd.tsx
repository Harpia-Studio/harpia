import type { EnvironmentId, IssueScopeRef } from "@harpia/contracts";
import { T, useGT } from "gt-react";
import { CornerDownLeftIcon, Loader2Icon, XIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { issueTrackerPresentation } from "../issuePresentation";
import { TaskStageIcon, type TaskBoardStage } from "../TaskVisuals";

export interface ScopedIssueScope {
  readonly environmentId: EnvironmentId;
  readonly scope: IssueScopeRef;
  /** Optional workspace label (e.g. Linear org slug) shown when multiple workspaces are connected. */
  readonly workspace?: string | undefined;
}

export function TaskBoardQuickAdd({
  stage,
  scopes,
  onCreate,
  onCancel,
}: {
  stage: TaskBoardStage;
  scopes: ReadonlyArray<ScopedIssueScope>;
  onCreate: (input: {
    readonly target: ScopedIssueScope;
    readonly title: string;
    readonly stage: TaskBoardStage;
  }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const defaultIndex = Math.max(
    0,
    scopes.findIndex(
      (item) => item.scope.tracker === "linear" || item.scope.tracker === "github-projects",
    ),
  );
  const [selectedIndex, setSelectedIndex] = useState(defaultIndex);
  const chosen = scopes[selectedIndex] ?? scopes[0];

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || !chosen || submitting) return;
    setSubmitting(true);
    const ok = await onCreate({ target: chosen, title: trimmed, stage });
    setSubmitting(false);
    if (ok) {
      setTitle("");
      onCancel();
    }
  };

  if (!chosen) return null;
  const tracker = issueTrackerPresentation(chosen.scope.tracker);

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="flex flex-col gap-2 rounded-md border border-primary/50 bg-card p-2.5 shadow-sm"
    >
      <div className="flex items-start gap-2">
        <span className="mt-1 shrink-0">
          <TaskStageIcon stage={stage} />
        </span>
        <input
          type="text"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
          placeholder={gt`Task title…`}
          disabled={submitting}
          autoFocus
          className="w-full bg-transparent text-sm leading-snug font-medium text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
      </div>
      <div className="flex items-center justify-between gap-2 pt-0.5">
        {scopes.length > 1 ? (
          <select
            value={selectedIndex}
            onChange={(event) => setSelectedIndex(Number(event.target.value))}
            disabled={submitting}
            className="max-w-44 truncate rounded border border-border/70 bg-background px-1.5 py-0.5 text-2xs text-muted-foreground focus:outline-none"
          >
            {scopes.map((item, idx) => (
              <option
                key={`${item.environmentId}:${item.scope.host ?? ""}:${item.scope.accountId ?? ""}:${item.scope.scope}`}
                value={idx}
              >
                {item.workspace
                  ? `${item.workspace} · ${item.scope.scope}`
                  : `${item.scope.tracker.toUpperCase()} · ${item.scope.scope}`}
              </option>
            ))}
          </select>
        ) : (
          <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
            <tracker.Icon aria-hidden className="size-3" />
            <span className="truncate">{chosen.scope.scope}</span>
          </span>
        )}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            aria-label={gt`Cancel quick add`}
            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
          <button
            type="submit"
            disabled={!title.trim() || submitting}
            className="inline-flex h-6 items-center gap-1 rounded bg-primary px-2 text-2xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {submitting ? (
              <Loader2Icon className="size-3 animate-spin" />
            ) : (
              <>
                <span>
                  <T>Add</T>
                </span>
                <CornerDownLeftIcon className="size-2.5" />
              </>
            )}
          </button>
        </div>
      </div>
    </form>
  );
}
