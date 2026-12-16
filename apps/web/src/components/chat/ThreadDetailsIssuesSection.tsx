import {
  IssueTrackerKind,
  threadIssueKeyOf,
  type EnvironmentId,
  type IssueListEntry,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadIssueLink,
} from "@harpia/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import { CheckIcon, Link2Icon, Loader2Icon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useState, type MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { useIssueList, useLinkedIssueDetail } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { textDirection } from "~/textDirection";

import { issueTrackerPresentation } from "../issue/issuePresentation";
import { resolveIssueStage, TaskPriorityIcon, TaskStageIcon } from "../issue/TaskVisuals";
import { PullRequestActorAvatar } from "../pullRequest/pullRequestPresentation";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { preloadIssueDetailPanel } from "./rightPanelSurfacePreload";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

function SidebarLinkedTaskRow({
  link,
  threadRef,
  onUnlink,
  unlinking,
}: {
  link: ThreadIssueLink;
  threadRef: ScopedThreadRef;
  onUnlink: (link: ThreadIssueLink) => void;
  unlinking: boolean;
}) {
  const gt = useGT();
  const configs = useServerConfigs();
  const detail = useLinkedIssueDetail(threadRef.environmentId, link, "thread-details");
  const trackerPresentation = issueTrackerPresentation(link.tracker);
  const title = detail?.title ?? link.title;
  const stage = detail ? resolveIssueStage(detail.state) : "todo";
  const firstAssignee = detail?.assignees[0];

  const handleOpen = (event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (configs.get(threadRef.environmentId)?.environment.capabilities.issues !== true) return;
    event.preventDefault();
    useRightPanelStore.getState().openIssue(threadRef, link);
  };

  const unlinkLabel = gt`Unlink ${{ key: link.displayKey }}`;

  return (
    <li
      className={cn(
        "group/task-row relative flex items-start rounded-lg py-1.5 transition-colors hover:bg-black/[0.035] dark:hover:bg-white/[0.08]",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <a
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={gt`Issue ${{ key: link.displayKey }}: ${{ title }}`}
        onPointerEnter={preloadIssueDetailPanel}
        onFocus={preloadIssueDetailPanel}
        onClick={handleOpen}
        className="flex min-w-0 flex-1 items-start gap-2.5 rounded-sm text-start focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">
          <TaskStageIcon stage={stage} color={detail?.state.color} />
        </span>
        <div className="min-w-0 flex-1">
          <div
            className="line-clamp-2 text-sm leading-4.5 font-medium text-foreground/80 group-hover/task-row:text-foreground"
            dir={textDirection(title)}
          >
            {title}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="font-mono font-medium tabular-nums text-foreground/80">
              {link.displayKey}
            </span>
            <trackerPresentation.Icon aria-hidden className="size-3 shrink-0 opacity-75" />
            {detail?.priority && detail.priority !== "none" ? (
              <TaskPriorityIcon priority={detail.priority} className="size-3" />
            ) : null}
            {detail?.state.name ? (
              <span className="truncate rounded bg-muted/70 px-1 py-px text-3xs leading-tight">
                {detail.state.name}
              </span>
            ) : null}
            {firstAssignee ? (
              <PullRequestActorAvatar
                actor={firstAssignee}
                className="size-3.5 ring-1 ring-background"
              />
            ) : null}
          </div>
        </div>
      </a>
      <span className="-me-1 shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover/task-row:opacity-100">
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              tone="muted"
              disabled={unlinking}
              aria-label={unlinkLabel}
              onClick={(event) => {
                event.stopPropagation();
                onUnlink(link);
              }}
            />
          }
          label={unlinkLabel}
        >
          <XIcon className="size-3" />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
}

function parsePastedIssueUrl(raw: string): {
  tracker: IssueTrackerKind;
  host: string;
  scope: string;
  key: string;
  displayKey: string;
  url: string;
} | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.hostname === "linear.app" || parsed.hostname.endsWith(".linear.app")) {
    const match = /^\/[^/]+\/issue\/(([A-Za-z][A-Za-z0-9]*)-[1-9]\d*)(?:\/|$)/.exec(
      parsed.pathname,
    );
    if (match) {
      const key = match[1]!.toUpperCase();
      const scope = match[2]!.toUpperCase();
      return {
        tracker: IssueTrackerKind.make("linear"),
        host: "linear.app",
        scope,
        key,
        displayKey: key,
        url: trimmed,
      };
    }
  }
  if (parsed.hostname === "github.com" || parsed.hostname === "www.github.com") {
    const projectMatch =
      /^\/(orgs|users)\/([^/]+)\/projects\/([1-9]\d*)(?:\/views\/[1-9]\d*)?\/?$/i.exec(
        parsed.pathname,
      );
    const itemId = parsed.searchParams.get("itemId")?.trim();
    if (projectMatch && itemId) {
      const scope = `${projectMatch[1]!.toLowerCase()}/${projectMatch[2]!}/projects/${projectMatch[3]!}`;
      return {
        tracker: IssueTrackerKind.make("github-projects"),
        host: "projects.github.com",
        scope,
        key: itemId,
        displayKey: itemId,
        url: trimmed,
      };
    }
  }
  const ghMatch = /^\/([^/]+\/[^/]+)\/issues\/(\d+)\/?$/.exec(parsed.pathname);
  if (ghMatch && (parsed.hostname === "github.com" || parsed.hostname.endsWith(".github.com"))) {
    return {
      tracker: IssueTrackerKind.make("github"),
      host: parsed.hostname,
      scope: ghMatch[1]!,
      key: ghMatch[2]!,
      displayKey: `#${ghMatch[2]!}`,
      url: trimmed,
    };
  }
  return null;
}

export function ThreadDetailsIssuesSection({
  environmentId,
  projectId,
  threadRef,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const configs = useServerConfigs();
  const issuesSupported = configs.get(environmentId)?.environment.capabilities.issues === true;
  const links = useQuietThreadShell(threadRef)?.issues ?? [];
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const linkCommand = useOrchestrationCommand(threadEnvironment.linkIssue);
  const unlinkCommand = useOrchestrationCommand(threadEnvironment.unlinkIssue);

  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const listTargets = open
    ? [
        {
          environmentId,
          input: {
            state: "all" as const,
            limit: 40,
            ...(debouncedQuery ? { query: debouncedQuery } : {}),
          },
        },
      ]
    : [];
  const issueList = useIssueList(listTargets);

  if (!issuesSupported && links.length === 0) return null;

  const linkedKeys = new Set(links.map((link) => threadIssueKeyOf(link)));
  const pastedUrlIssue = parsePastedIssueUrl(query);

  const toggleIssueEntry = async (entry: IssueListEntry) => {
    const key = threadIssueKeyOf(entry);
    setBusyKey(key);
    if (linkedKeys.has(key)) {
      await unlinkCommand({
        environmentId,
        input: {
          threadId: threadRef.threadId,
          tracker: entry.tracker,
          host: entry.host,
          scope: entry.scope,
          key: entry.key,
        },
      });
    } else {
      await linkCommand({
        environmentId,
        input: {
          threadId: threadRef.threadId,
          projectId: entry.projectId,
          tracker: entry.tracker,
          host: entry.host,
          scope: entry.scope,
          key: entry.key,
          url: entry.url,
          displayKey: entry.displayKey,
          title: entry.title,
          source: "manual",
        },
      });
    }
    setBusyKey(null);
  };

  const handleLinkPastedUrl = async () => {
    if (!pastedUrlIssue) return;
    const key = threadIssueKeyOf(pastedUrlIssue);
    setBusyKey(key);
    await linkCommand({
      environmentId,
      input: {
        threadId: threadRef.threadId,
        projectId,
        tracker: pastedUrlIssue.tracker,
        host: pastedUrlIssue.host,
        scope: pastedUrlIssue.scope,
        key: pastedUrlIssue.key,
        url: pastedUrlIssue.url,
        displayKey: pastedUrlIssue.displayKey,
        title: pastedUrlIssue.displayKey,
        source: "manual",
      },
    });
    setQuery("");
    setBusyKey(null);
  };

  const handleUnlink = async (link: ThreadIssueLink) => {
    const key = threadIssueKeyOf(link);
    setBusyKey(key);
    await unlinkCommand({
      environmentId,
      input: {
        threadId: threadRef.threadId,
        tracker: link.tracker,
        host: link.host,
        scope: link.scope,
        key: link.key,
      },
    });
    setBusyKey(null);
  };

  const allEntries = issueList.answers.flatMap(([, answer]) => answer.entries);
  const sortedEntries = [...allEntries].sort((a, b) => {
    if (a.tracker === "linear" && b.tracker !== "linear") return -1;
    if (b.tracker === "linear" && a.tracker !== "linear") return 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const pickerPopover = issuesSupported ? (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          links.length === 0 ? (
            <ThreadDetailsControl size="sm" variant="ghost" part="row" />
          ) : (
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt`Link tasks`}
            />
          )
        }
      >
        {links.length === 0 ? (
          <>
            <Link2Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span
              className={cn("min-w-0 flex-1 truncate text-left", THREAD_DETAILS_PANEL_LABEL_CLASS)}
            >
              <T>Link Linear / Issue</T>
            </span>
            <PlusIcon aria-hidden className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} />
          </>
        ) : (
          <PlusIcon className="size-3.5" />
        )}
      </PopoverTrigger>
      <PopoverPopup align="end" side="left" sideOffset={8} width="md" padding="none">
        <div className="flex flex-col">
          <div className="flex items-center gap-2 border-b border-border/70 px-3 py-2">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={gt`Search tasks (e.g. BID-123) or paste URL…`}
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              autoFocus
            />
            {query ? (
              <button
                type="button"
                aria-label={gt`Clear search`}
                onClick={() => setQuery("")}
                className="text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            ) : null}
          </div>

          <div className="max-h-72 overflow-y-auto p-1.5">
            {pastedUrlIssue && !linkedKeys.has(threadIssueKeyOf(pastedUrlIssue)) ? (
              <button
                type="button"
                onClick={() => void handleLinkPastedUrl()}
                disabled={busyKey === threadIssueKeyOf(pastedUrlIssue)}
                className="mb-1 flex w-full items-center gap-2 rounded-md bg-accent/50 px-2.5 py-2 text-start text-xs font-medium text-foreground hover:bg-accent"
              >
                <Link2Icon className="size-3.5 shrink-0 text-primary" />
                <span className="truncate">
                  <T>
                    Link <Var>{pastedUrlIssue.displayKey}</Var> from URL
                  </T>
                </span>
              </button>
            ) : null}

            {issueList.isPending && sortedEntries.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
                <Loader2Icon className="size-3.5 animate-spin" />
                <span>
                  <T>Loading tasks…</T>
                </span>
              </div>
            ) : sortedEntries.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                <T>No tasks found. Paste a Linear or GitHub issue URL above to link directly.</T>
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {sortedEntries.map((entry) => {
                  const key = threadIssueKeyOf(entry);
                  const isLinked = linkedKeys.has(key);
                  const isBusy = busyKey === key;
                  const stage = resolveIssueStage(entry.state);
                  const tracker = issueTrackerPresentation(entry.tracker);
                  return (
                    <button
                      key={`${entry.projectId}:${key}`}
                      type="button"
                      disabled={isBusy}
                      onClick={() => void toggleIssueEntry(entry)}
                      className={cn(
                        "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-start transition-colors hover:bg-accent/60",
                        isLinked && "bg-accent/40",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                          isLinked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background",
                        )}
                      >
                        {isBusy ? (
                          <Loader2Icon className="size-2.5 animate-spin" />
                        ) : isLinked ? (
                          <CheckIcon className="size-2.5" />
                        ) : null}
                      </span>
                      <span className="mt-0.5 shrink-0">
                        <TaskStageIcon stage={stage} color={entry.state.color} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-1 text-xs font-medium text-foreground">
                          {entry.title}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
                          <span className="font-mono">{entry.displayKey}</span>
                          <tracker.Icon aria-hidden className="size-3 shrink-0 opacity-75" />
                          {entry.priority && entry.priority !== "none" ? (
                            <TaskPriorityIcon priority={entry.priority} className="size-3" />
                          ) : null}
                          <span className="truncate">{entry.state.name}</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-border/70 px-3 py-1.5 text-2xs text-muted-foreground">
            <span>
              {links.length === 0 ? (
                <T>Select one or more tasks</T>
              ) : (
                gt`${plural(
                  { count: links.length },
                  {
                    one: part`${{ count: links.length }} task linked`,
                    other: part`${{ count: links.length }} tasks linked`,
                  },
                )}`
              )}
            </span>
            <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
              <T>Done</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  ) : null;

  if (links.length === 0) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-issues-heading"
        title={gt`Tasks`}
        showHeading={false}
        separated={false}
      >
        {pickerPopover}
      </ThreadDetailsSection>
    );
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-issues-heading"
      title={gt`Tasks`}
      separated={false}
      actions={pickerPopover}
    >
      <ul className="m-0 flex list-none flex-col p-0">
        {links.map((link) => (
          <SidebarLinkedTaskRow
            key={threadIssueKeyOf(link)}
            link={link}
            threadRef={threadRef}
            unlinking={busyKey === threadIssueKeyOf(link)}
            onUnlink={(item) => void handleUnlink(item)}
          />
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
