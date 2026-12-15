import type { IssuePriority, IssueState, IssueStateType } from "@harpia/contracts";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";

export type TaskBoardStage = "backlog" | "todo" | "in_progress" | "completed" | "canceled";

export function resolveIssueStage(state: IssueState): TaskBoardStage {
  if (
    state.type === "canceled" ||
    state.closeReason === "canceled" ||
    state.closeReason === "duplicate"
  ) {
    return "canceled";
  }
  if (state.type === "completed" || state.category === "closed") {
    return "completed";
  }
  if (state.type === "started") return "in_progress";
  if (state.type === "unstarted") return "todo";
  if (state.type === "backlog" || state.type === "triage") return "backlog";

  const lower = state.name.trim().toLowerCase();
  if (lower.includes("cancel") || lower.includes("wontfix") || lower.includes("duplicate")) {
    return "canceled";
  }
  if (
    lower.includes("done") ||
    lower.includes("complete") ||
    lower.includes("closed") ||
    lower.includes("shipped")
  ) {
    return "completed";
  }
  if (
    lower.includes("progress") ||
    lower.includes("review") ||
    lower.includes("doing") ||
    lower.includes("active") ||
    lower.includes("qa") ||
    lower.includes("testing")
  ) {
    return "in_progress";
  }
  if (lower.includes("backlog") || lower.includes("triage") || lower.includes("icebox")) {
    return "backlog";
  }
  return "todo";
}

export function stageToLinearStateType(stage: TaskBoardStage): IssueStateType {
  switch (stage) {
    case "backlog":
      return "backlog";
    case "todo":
      return "unstarted";
    case "in_progress":
      return "started";
    case "completed":
      return "completed";
    case "canceled":
      return "canceled";
  }
}

export const PRIORITY_ORDER: ReadonlyArray<IssuePriority> = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
];

export function priorityRank(priority: IssuePriority | undefined): number {
  switch (priority) {
    case "urgent":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

export function priorityLabel(priority: IssuePriority | undefined): string {
  switch (priority) {
    case "urgent":
      return m(msg("Urgent"));
    case "high":
      return m(msg("High"));
    case "medium":
      return m(msg("Medium"));
    case "low":
      return m(msg("Low"));
    default:
      return m(msg("No priority"));
  }
}

export function TaskStageIcon({
  stage,
  color,
  className,
}: {
  stage: TaskBoardStage;
  color?: string | undefined;
  className?: string;
}) {
  const customStyle = color ? { color } : undefined;
  switch (stage) {
    case "backlog":
      return (
        <svg
          aria-hidden
          viewBox="0 0 14 14"
          fill="none"
          style={customStyle}
          className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
        >
          <circle
            cx="7"
            cy="7"
            r="5.25"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="2 2"
          />
        </svg>
      );
    case "todo":
      return (
        <svg
          aria-hidden
          viewBox="0 0 14 14"
          fill="none"
          style={customStyle}
          className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
        >
          <circle cx="7" cy="7" r="5.25" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case "in_progress":
      return (
        <svg
          aria-hidden
          viewBox="0 0 14 14"
          fill="none"
          style={customStyle}
          className={cn("size-3.5 shrink-0 text-warning", className)}
        >
          <circle cx="7" cy="7" r="5.25" stroke="currentColor" strokeWidth="1.5" />
          <path d="M7 3.25a3.75 3.75 0 0 1 0 7.5Z" fill="currentColor" />
        </svg>
      );
    case "completed":
      return (
        <svg
          aria-hidden
          viewBox="0 0 14 14"
          fill="none"
          style={customStyle}
          className={cn("size-3.5 shrink-0 text-success", className)}
        >
          <circle cx="7" cy="7" r="6" fill="currentColor" />
          <path
            d="M4.4 7.2 6.2 9l3.5-3.8"
            stroke="var(--background)"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "canceled":
      return (
        <svg
          aria-hidden
          viewBox="0 0 14 14"
          fill="none"
          style={customStyle}
          className={cn("size-3.5 shrink-0 text-muted-foreground/70", className)}
        >
          <circle cx="7" cy="7" r="5.25" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M5 5l4 4M9 5l-4 4"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}

export function TaskPriorityIcon({
  priority = "none",
  className,
}: {
  priority?: IssuePriority | undefined;
  className?: string;
}) {
  if (priority === "urgent") {
    return (
      <svg
        aria-hidden
        viewBox="0 0 14 14"
        fill="none"
        className={cn("size-3.5 shrink-0 text-destructive", className)}
      >
        <rect x="1.5" y="1.5" width="11" height="11" rx="2.5" fill="currentColor" />
        <path
          d="M7 4v3.4M7 9.75h.01"
          stroke="var(--background)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (priority === "none") {
    return (
      <svg
        aria-hidden
        viewBox="0 0 14 14"
        fill="none"
        className={cn("size-3.5 shrink-0 text-muted-foreground/60", className)}
      >
        <path
          d="M2.5 7h2M6 7h2M9.5 7h2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  const activeBars = priority === "high" ? 3 : priority === "medium" ? 2 : 1;
  const toneClass =
    priority === "high"
      ? "text-warning"
      : priority === "medium"
        ? "text-info"
        : "text-muted-foreground";
  return (
    <svg
      aria-hidden
      viewBox="0 0 14 14"
      fill="none"
      className={cn("size-3.5 shrink-0", toneClass, className)}
    >
      <rect x="2" y="8.5" width="2.2" height="3.5" rx="0.7" fill="currentColor" />
      <rect
        x="5.9"
        y="5.5"
        width="2.2"
        height="6.5"
        rx="0.7"
        fill="currentColor"
        opacity={activeBars >= 2 ? 1 : 0.25}
      />
      <rect
        x="9.8"
        y="2.5"
        width="2.2"
        height="9.5"
        rx="0.7"
        fill="currentColor"
        opacity={activeBars >= 3 ? 1 : 0.25}
      />
    </svg>
  );
}

export function formatDueDateInfo(dueDate: string | null | undefined): {
  readonly label: string;
  readonly tone: "overdue" | "soon" | "normal";
} | null {
  if (!dueDate) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dueDate);
  if (!match) return { label: dueDate, tone: "normal" };
  const target = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((target.getTime() - today.getTime()) / 86_400_000);
  const label = target.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (diffDays < 0) return { label, tone: "overdue" };
  if (diffDays <= 2) return { label, tone: "soon" };
  return { label, tone: "normal" };
}
