import type { IssuePriority } from "@harpia/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { CalendarIcon, FolderIcon, Loader2Icon, TagIcon, XIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../../ui/button";
import { Dialog, DialogPopup } from "../../ui/dialog";
import {
  PRIORITY_ORDER,
  priorityLabel,
  TaskPriorityIcon,
  TaskStageIcon,
  type TaskBoardStage,
} from "../TaskVisuals";
import type { ScopedIssueScope } from "./TaskBoardQuickAdd";

const STAGES = [
  { stage: "backlog" as const, label: msg("Backlog") },
  { stage: "todo" as const, label: msg("To Do") },
  { stage: "in_progress" as const, label: msg("In Progress") },
  { stage: "completed" as const, label: msg("Completed") },
];

export function TaskCreateModal({
  open,
  initialStage,
  scopes,
  defaultLabels,
  defaultPriority,
  onClose,
  onCreate,
}: {
  open: boolean;
  initialStage: TaskBoardStage;
  scopes: ReadonlyArray<ScopedIssueScope>;
  defaultLabels?: ReadonlyArray<string>;
  defaultPriority?: IssuePriority;
  onClose: () => void;
  onCreate: (input: {
    readonly target: ScopedIssueScope;
    readonly title: string;
    readonly body: string;
    readonly stage: TaskBoardStage;
    readonly priority: IssuePriority;
    readonly dueDate: string | null;
    readonly labels: ReadonlyArray<string>;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const defaultScopeIdx = Math.max(
    0,
    scopes.findIndex(
      (item) => item.scope.tracker === "linear" || item.scope.tracker === "github-projects",
    ),
  );
  const [scopeIndex, setScopeIndex] = useState(defaultScopeIdx);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [stage, setStage] = useState<TaskBoardStage>(initialStage);
  const [priority, setPriority] = useState<IssuePriority>(defaultPriority ?? "none");
  const [dueDate, setDueDate] = useState("");
  const [labelsInput, setLabelsInput] = useState((defaultLabels ?? []).join(", "));
  const [submitting, setSubmitting] = useState(false);

  const chosen = scopes[scopeIndex] ?? scopes[0];

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || !chosen || submitting) return;
    setSubmitting(true);
    const labels = labelsInput
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const ok = await onCreate({
      target: chosen,
      title: trimmed,
      body,
      stage,
      priority,
      dueDate: dueDate.trim() ? dueDate.trim() : null,
      labels,
    });
    setSubmitting(false);
    if (ok) {
      setTitle("");
      setBody("");
      setDueDate("");
      onClose();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogPopup className="max-w-3xl overflow-hidden">
        <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col">
          <div className="flex items-center justify-between border-b border-border/70 px-4 py-3">
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <span>
                <T>New Task</T>
              </span>
              {chosen ? (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground">
                  {chosen.workspace
                    ? `${chosen.workspace} · ${chosen.scope.scope}`
                    : `${chosen.scope.tracker.toUpperCase()} · ${chosen.scope.scope}`}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={gt`Close`}
              className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <XIcon className="size-4" />
            </button>
          </div>

          <div className="grid min-h-85 grid-cols-1 md:grid-cols-[1fr_240px]">
            <div className="flex flex-col gap-3 border-b border-border/70 p-4 md:border-r md:border-b-0">
              <input
                type="text"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={gt`Task title`}
                autoFocus
                className="w-full bg-transparent text-lg font-semibold text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
              />
              <textarea
                value={body}
                onChange={(event) => setBody(event.target.value)}
                placeholder={gt`Add description (Markdown supported)…`}
                rows={9}
                className="w-full flex-1 resize-none bg-transparent text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
              />
            </div>

            <div className="flex flex-col justify-between gap-4 bg-muted/20 p-3.5">
              <div className="flex flex-col gap-3">
                {scopes.length > 1 ? (
                  <label className="flex flex-col gap-1">
                    <span className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                      <FolderIcon className="size-3" />
                      <span>
                        <T>Team / Repo</T>
                      </span>
                    </span>
                    <select
                      value={scopeIndex}
                      onChange={(event) => setScopeIndex(Number(event.target.value))}
                      className="h-8 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground focus:outline-none"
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
                  </label>
                ) : null}

                <div className="flex flex-col gap-1">
                  <span className="text-2xs font-medium text-muted-foreground">
                    <T>Status</T>
                  </span>
                  <div className="grid grid-cols-2 gap-1">
                    {STAGES.map((item) => (
                      <button
                        key={item.stage}
                        type="button"
                        onClick={() => setStage(item.stage)}
                        className={cn(
                          "flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs transition-colors",
                          stage === item.stage
                            ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                            : "border-border/60 bg-background/60 text-muted-foreground hover:bg-accent/50",
                        )}
                      >
                        <TaskStageIcon stage={item.stage} />
                        <span className="truncate">{resolve(item.label)}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-2xs font-medium text-muted-foreground">
                    <T>Priority</T>
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {PRIORITY_ORDER.map((level) => (
                      <button
                        key={level}
                        type="button"
                        onClick={() => setPriority(level)}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-2xs transition-colors",
                          priority === level
                            ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                            : "border-border/60 bg-background/60 text-muted-foreground hover:bg-accent/50",
                        )}
                      >
                        <TaskPriorityIcon priority={level} className="size-3" />
                        <span>{priorityLabel(level)}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex flex-col gap-1">
                  <span className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                    <CalendarIcon className="size-3" />
                    <span>
                      <T>Due date</T>
                    </span>
                  </span>
                  <input
                    type="date"
                    value={dueDate}
                    onChange={(event) => setDueDate(event.target.value)}
                    className="h-8 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                    <TagIcon className="size-3" />
                    <span>
                      <T>Labels</T>
                    </span>
                  </span>
                  <input
                    type="text"
                    value={labelsInput}
                    onChange={(event) => setLabelsInput(event.target.value)}
                    placeholder={gt`bug, frontend…`}
                    className="h-8 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
                  />
                </label>
              </div>

              <Button type="submit" disabled={!title.trim() || !chosen || submitting}>
                {submitting ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
                <span>
                  <T>Create Task</T>
                </span>
              </Button>
            </div>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
