import type { EnvironmentId, IssueListEntry, IssuePriority } from "@harpia/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { CalendarIcon, FolderIcon, MessageSquareIcon, UserIcon } from "lucide-react";
import { useState, type DragEvent, type MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { PullRequestActorAvatar } from "../../pullRequest/pullRequestPresentation";
import { issueTrackerPresentation } from "../issuePresentation";
import {
  formatDueDateInfo,
  PRIORITY_ORDER,
  priorityLabel,
  resolveIssueStage,
  TaskPriorityIcon,
  TaskStageIcon,
  type TaskBoardStage,
} from "../TaskVisuals";

export interface BoardIssueItem {
  readonly environmentId: EnvironmentId;
  readonly entry: IssueListEntry;
}

const STAGE_OPTIONS = [
  { stage: "backlog" as const, label: msg("Backlog") },
  { stage: "todo" as const, label: msg("To Do") },
  { stage: "in_progress" as const, label: msg("In Progress") },
  { stage: "completed" as const, label: msg("Completed") },
  { stage: "canceled" as const, label: msg("Canceled") },
];

export function TaskBoardCard({
  item,
  selected,
  dragging,
  onSelect,
  onHover,
  onChangeStage,
  onChangePriority,
  onDragStart,
  onDragEnd,
}: {
  item: BoardIssueItem;
  selected: boolean;
  dragging: boolean;
  onSelect: (item: BoardIssueItem) => void;
  onHover?: (item: BoardIssueItem) => void;
  onChangeStage: (item: BoardIssueItem, stage: TaskBoardStage) => void;
  onChangePriority: (item: BoardIssueItem, priority: IssuePriority) => void;
  onDragStart: (event: DragEvent<HTMLDivElement>, item: BoardIssueItem) => void;
  onDragEnd: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { entry } = item;
  const stage = resolveIssueStage(entry.state);
  const tracker = issueTrackerPresentation(entry.tracker);
  const dueInfo = formatDueDateInfo(entry.dueDate);
  const firstAssignee = entry.assignees[0];

  const [statusOpen, setStatusOpen] = useState(false);
  const [priorityOpen, setPriorityOpen] = useState(false);

  const stop = (event: MouseEvent) => {
    event.stopPropagation();
  };

  const hasMeta =
    Boolean(entry.priority && entry.priority !== "none") ||
    dueInfo !== null ||
    entry.labels.length > 0 ||
    entry.commentCount > 0 ||
    Boolean(entry.projectTitle);

  return (
    <div
      draggable
      onDragStart={(event) => onDragStart(event, item)}
      onDragEnd={onDragEnd}
      onPointerEnter={() => onHover?.(item)}
      onClick={() => onSelect(item)}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(item);
        }
      }}
      className={cn(
        "group/card relative flex cursor-pointer flex-col gap-2 rounded-md border border-border/70 bg-card p-2.5 text-start transition-colors select-none hover:border-border hover:bg-accent/35 focus-visible:outline-2 focus-visible:outline-ring",
        selected && "border-primary/60 bg-accent/45 ring-1 ring-primary/30",
        dragging && "scale-95 rotate-1 opacity-45 shadow-lg",
      )}
    >
      <div className="absolute top-2 right-2 flex items-center" onClick={stop}>
        {firstAssignee ? (
          <PullRequestActorAvatar actor={firstAssignee} className="size-5 ring-1 ring-border/70" />
        ) : (
          <span
            aria-label={gt`Unassigned`}
            className="flex size-5 items-center justify-center rounded-full border border-dashed border-border/70 text-muted-foreground/60"
          >
            <UserIcon className="size-3" />
          </span>
        )}
      </div>

      <div className="flex items-start gap-2 pr-7">
        <div onClick={stop} className="mt-0.5 shrink-0">
          <Popover open={statusOpen} onOpenChange={setStatusOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label={gt`Status: ${{ status: entry.state.name }}`}
                  className="flex size-4.5 items-center justify-center rounded hover:bg-accent"
                />
              }
            >
              <TaskStageIcon stage={stage} color={entry.state.color} />
            </PopoverTrigger>
            <PopoverPopup align="start" side="bottom" sideOffset={4} width="auto" padding="none">
              <div className="flex min-w-40 flex-col p-1">
                <div className="px-2 py-1 text-3xs font-medium tracking-wide text-muted-foreground uppercase">
                  <T>Move to status</T>
                </div>
                {STAGE_OPTIONS.map((option) => (
                  <button
                    key={option.stage}
                    type="button"
                    onClick={() => {
                      setStatusOpen(false);
                      if (option.stage !== stage) onChangeStage(item, option.stage);
                    }}
                    className={cn(
                      "flex items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent",
                      option.stage === stage && "bg-accent/60 font-medium",
                    )}
                  >
                    <TaskStageIcon stage={option.stage} />
                    <span>{resolve(option.label)}</span>
                  </button>
                ))}
              </div>
            </PopoverPopup>
          </Popover>
        </div>

        <div className="min-w-0 flex-1">
          <div className="mb-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
            <tracker.Icon aria-hidden className="size-3 shrink-0 opacity-75" />
            <span className="font-mono font-medium tabular-nums">{entry.displayKey}</span>
          </div>
          <div
            className="line-clamp-2 text-sm leading-snug font-medium text-foreground"
            dir={textDirection(entry.title)}
          >
            {entry.title}
          </div>
        </div>
      </div>

      {hasMeta ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <div onClick={stop}>
            <Popover open={priorityOpen} onOpenChange={setPriorityOpen}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`Priority: ${{ priority: priorityLabel(entry.priority) }}`}
                    className="flex h-5 items-center gap-1 rounded border border-border/60 bg-background/60 px-1.5 text-2xs text-muted-foreground hover:border-border hover:bg-accent"
                  />
                }
              >
                <TaskPriorityIcon priority={entry.priority} className="size-3" />
              </PopoverTrigger>
              <PopoverPopup align="start" side="bottom" sideOffset={4} width="auto" padding="none">
                <div className="flex min-w-36 flex-col p-1">
                  <div className="px-2 py-1 text-3xs font-medium tracking-wide text-muted-foreground uppercase">
                    <T>Priority</T>
                  </div>
                  {PRIORITY_ORDER.map((level) => (
                    <button
                      key={level}
                      type="button"
                      onClick={() => {
                        setPriorityOpen(false);
                        if (level !== (entry.priority ?? "none")) onChangePriority(item, level);
                      }}
                      className={cn(
                        "flex items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent",
                        level === (entry.priority ?? "none") && "bg-accent/60 font-medium",
                      )}
                    >
                      <TaskPriorityIcon priority={level} />
                      <span>{priorityLabel(level)}</span>
                    </button>
                  ))}
                </div>
              </PopoverPopup>
            </Popover>
          </div>

          {dueInfo ? (
            <span
              className={cn(
                "inline-flex h-5 items-center gap-1 rounded border px-1.5 text-2xs font-medium tabular-nums",
                dueInfo.tone === "overdue"
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : dueInfo.tone === "soon"
                    ? "border-warning/40 bg-warning/10 text-warning"
                    : "border-border/60 bg-background/60 text-muted-foreground",
              )}
            >
              <CalendarIcon className="size-2.5" />
              <span>{dueInfo.label}</span>
            </span>
          ) : null}

          {entry.labels.slice(0, 3).map((label) => (
            <span
              key={label.name}
              className="inline-flex h-5 max-w-28 items-center gap-1 rounded border border-border/60 bg-background/60 px-1.5 text-2xs text-muted-foreground"
            >
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{
                  backgroundColor: label.color
                    ? `#${label.color.replace(/^#/, "")}`
                    : "currentColor",
                }}
              />
              <span className="truncate">{label.name}</span>
            </span>
          ))}
          {entry.labels.length > 3 ? (
            <span className="text-3xs text-muted-foreground">+{entry.labels.length - 3}</span>
          ) : null}

          <span className="inline-flex h-5 max-w-28 items-center gap-1 rounded bg-muted/60 px-1.5 text-3xs text-muted-foreground">
            <FolderIcon className="size-2.5 shrink-0 opacity-70" />
            <span className="truncate">{entry.scope}</span>
          </span>

          {entry.commentCount > 0 ? (
            <span className="ms-auto inline-flex items-center gap-0.5 text-2xs text-muted-foreground tabular-nums">
              <MessageSquareIcon className="size-3" />
              <span>{entry.commentCount}</span>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
