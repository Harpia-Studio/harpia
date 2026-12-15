import { issueEntryKey } from "@harpia/client-runtime/state/issues";
import type { IssuePriority } from "@harpia/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useRef, useState, type DragEvent, type MouseEvent } from "react";

import { cn } from "~/lib/utils";

import {
  priorityRank,
  resolveIssueStage,
  TaskStageIcon,
  type TaskBoardStage,
} from "../TaskVisuals";
import { TaskBoardCard, type BoardIssueItem } from "./TaskBoardCard";
import { TaskBoardQuickAdd, type ScopedIssueScope } from "./TaskBoardQuickAdd";

export type BoardSortMode = "priority" | "dueDate" | "updated" | "created";

const CORE_COLUMNS = [
  { stage: "backlog" as const, title: msg("Backlog") },
  { stage: "todo" as const, title: msg("To Do") },
  { stage: "in_progress" as const, title: msg("In Progress") },
  { stage: "completed" as const, title: msg("Completed") },
];

const CANCELED_COLUMN = { stage: "canceled" as const, title: msg("Canceled") };

function sortColumnItems(
  items: ReadonlyArray<BoardIssueItem>,
  sortMode: BoardSortMode,
): BoardIssueItem[] {
  return [...items].sort((a, b) => {
    if (sortMode === "priority") {
      const diff = priorityRank(a.entry.priority) - priorityRank(b.entry.priority);
      if (diff !== 0) return diff;
      return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
    }
    if (sortMode === "dueDate") {
      const aDue = a.entry.dueDate ?? "9999-12-31";
      const bDue = b.entry.dueDate ?? "9999-12-31";
      if (aDue !== bDue) return aDue.localeCompare(bDue);
      const diff = priorityRank(a.entry.priority) - priorityRank(b.entry.priority);
      if (diff !== 0) return diff;
      return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
    }
    if (sortMode === "created") {
      return b.entry.createdAt.localeCompare(a.entry.createdAt);
    }
    return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
  });
}

function ColumnSkeleton() {
  return (
    <div className="flex flex-col gap-2">
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className="flex flex-col gap-2 rounded-md border border-border/50 bg-card/60 p-2.5"
        >
          <div className="h-3 w-16 animate-pulse rounded bg-muted" />
          <div className="h-3.5 w-4/5 animate-pulse rounded bg-muted" />
          <div className="flex gap-1.5 pt-1">
            <div className="h-4 w-10 animate-pulse rounded bg-muted" />
            <div className="h-4 w-14 animate-pulse rounded bg-muted" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function TaskBoard({
  items,
  loading,
  sortMode,
  showCanceled,
  selectedKey,
  writableScopes,
  onSelectItem,
  onHoverItem,
  onMoveStage,
  onChangePriority,
  onQuickCreate,
  onOpenCreateModal,
}: {
  items: ReadonlyArray<BoardIssueItem>;
  loading: boolean;
  sortMode: BoardSortMode;
  showCanceled: boolean;
  selectedKey: string | null;
  writableScopes: ReadonlyArray<ScopedIssueScope>;
  onSelectItem: (item: BoardIssueItem) => void;
  onHoverItem?: (item: BoardIssueItem) => void;
  onMoveStage: (item: BoardIssueItem, targetStage: TaskBoardStage) => void;
  onChangePriority: (item: BoardIssueItem, priority: IssuePriority) => void;
  onQuickCreate: (input: {
    readonly target: ScopedIssueScope;
    readonly title: string;
    readonly stage: TaskBoardStage;
  }) => Promise<boolean>;
  onOpenCreateModal: (stage: TaskBoardStage) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [quickAddStage, setQuickAddStage] = useState<TaskBoardStage | null>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<TaskBoardStage | null>(null);
  const dragItemRef = useRef<BoardIssueItem | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const panStateRef = useRef<{ active: boolean; startX: number; scrollLeft: number }>({
    active: false,
    startX: 0,
    scrollLeft: 0,
  });
  const [panning, setPanning] = useState(false);

  const columns = showCanceled ? [...CORE_COLUMNS, CANCELED_COLUMN] : CORE_COLUMNS;

  const grouped = new Map<TaskBoardStage, BoardIssueItem[]>();
  for (const col of columns) grouped.set(col.stage, []);
  for (const item of items) {
    const stage = resolveIssueStage(item.entry.state);
    const bucket = grouped.get(stage);
    if (bucket !== undefined) bucket.push(item);
  }

  const handleBoardMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest("button, a, input, select, textarea, [draggable='true']")
    ) {
      return;
    }
    const container = scrollRef.current;
    if (!container) return;
    panStateRef.current = {
      active: true,
      startX: event.clientX,
      scrollLeft: container.scrollLeft,
    };
    setPanning(true);
  };

  const handleBoardMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    if (!panStateRef.current.active || !scrollRef.current) return;
    const dx = event.clientX - panStateRef.current.startX;
    scrollRef.current.scrollLeft = panStateRef.current.scrollLeft - dx;
  };

  const stopPan = () => {
    if (!panStateRef.current.active) return;
    panStateRef.current.active = false;
    setPanning(false);
  };

  const handleDragStart = (event: DragEvent<HTMLDivElement>, item: BoardIssueItem) => {
    dragItemRef.current = item;
    const key = `${item.environmentId}:${issueEntryKey(item.entry)}`;
    setDraggingKey(key);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", key);
  };

  const handleDragEnd = () => {
    dragItemRef.current = null;
    setDraggingKey(null);
    setDragOverStage(null);
  };

  const handleColumnDrop = (event: DragEvent<HTMLDivElement>, stage: TaskBoardStage) => {
    event.preventDefault();
    const dragged = dragItemRef.current;
    setDragOverStage(null);
    setDraggingKey(null);
    dragItemRef.current = null;
    if (!dragged) return;
    if (resolveIssueStage(dragged.entry.state) === stage) return;
    onMoveStage(dragged, stage);
  };

  const scrollToColumn = (stage: TaskBoardStage) => {
    const el = scrollRef.current?.querySelector(`[data-board-column="${stage}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "start" });
  };

  const canCreate = writableScopes.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 overflow-x-auto pb-2 md:hidden">
        {columns.map((col) => {
          const count = grouped.get(col.stage)?.length ?? 0;
          return (
            <button
              key={col.stage}
              type="button"
              onClick={() => scrollToColumn(col.stage)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/70 bg-card px-2.5 py-1 text-xs font-medium text-foreground"
            >
              <TaskStageIcon stage={col.stage} />
              <span>{resolve(col.title)}</span>
              <span className="font-mono text-2xs text-muted-foreground">{count}</span>
            </button>
          );
        })}
      </div>

      <div
        ref={scrollRef}
        onMouseDown={handleBoardMouseDown}
        onMouseMove={handleBoardMouseMove}
        onMouseUp={stopPan}
        onMouseLeave={stopPan}
        className={cn(
          "flex min-h-0 flex-1 flex-col gap-3 overflow-x-auto pb-4 md:flex-row md:items-start md:gap-2.5",
          panning ? "cursor-grabbing select-none" : "md:cursor-grab",
        )}
      >
        {columns.map((col) => {
          const columnTitle = resolve(col.title);
          const columnItems = sortColumnItems(grouped.get(col.stage) ?? [], sortMode);
          const isDropTarget = dragOverStage === col.stage;

          return (
            <div
              key={col.stage}
              data-board-column={col.stage}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (dragOverStage !== col.stage) setDragOverStage(col.stage);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setDragOverStage((prev) => (prev === col.stage ? null : prev));
                }
              }}
              onDrop={(event) => handleColumnDrop(event, col.stage)}
              className={cn(
                "flex w-full shrink-0 flex-col rounded-lg border border-border/60 bg-muted/25 p-2 transition-colors md:w-84 md:min-w-84 md:max-w-84",
                isDropTarget && "border-primary/60 bg-primary/5 ring-1 ring-primary/30",
              )}
            >
              <div className="mb-2 flex items-center justify-between gap-2 px-1 py-0.5">
                <div className="flex min-w-0 items-center gap-2">
                  <TaskStageIcon stage={col.stage} />
                  <h2 className="truncate text-xs font-semibold text-foreground">{columnTitle}</h2>
                  <span className="rounded-full bg-muted px-1.5 py-px font-mono text-2xs text-muted-foreground tabular-nums">
                    {columnItems.length}
                  </span>
                </div>
                {canCreate ? (
                  <button
                    type="button"
                    aria-label={gt`Add task to ${{ column: columnTitle }}`}
                    onClick={(event) => {
                      if (event.shiftKey) {
                        onOpenCreateModal(col.stage);
                      } else {
                        setQuickAddStage(col.stage);
                      }
                    }}
                    className="flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <PlusIcon className="size-3.5" />
                  </button>
                ) : null}
              </div>

              <div className="flex min-h-14 flex-col gap-1.5">
                {loading && columnItems.length === 0 ? (
                  <ColumnSkeleton />
                ) : (
                  columnItems.map((item) => {
                    const key = `${item.environmentId}:${issueEntryKey(item.entry)}`;
                    return (
                      <TaskBoardCard
                        key={key}
                        item={item}
                        selected={selectedKey === key}
                        dragging={draggingKey === key}
                        onSelect={onSelectItem}
                        {...(onHoverItem ? { onHover: onHoverItem } : {})}
                        onChangeStage={onMoveStage}
                        onChangePriority={onChangePriority}
                        onDragStart={handleDragStart}
                        onDragEnd={handleDragEnd}
                      />
                    );
                  })
                )}

                {quickAddStage === col.stage ? (
                  <TaskBoardQuickAdd
                    stage={col.stage}
                    scopes={writableScopes}
                    onCreate={onQuickCreate}
                    onCancel={() => setQuickAddStage(null)}
                  />
                ) : null}
              </div>

              {canCreate && quickAddStage !== col.stage ? (
                <button
                  type="button"
                  onClick={(event) => {
                    if (event.shiftKey) {
                      onOpenCreateModal(col.stage);
                    } else {
                      setQuickAddStage(col.stage);
                    }
                  }}
                  className="mt-2 flex h-9 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-border/70 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-accent/40 hover:text-foreground"
                >
                  <PlusIcon className="size-3.5" />
                  <span>
                    <T>Add task</T>
                  </span>
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
