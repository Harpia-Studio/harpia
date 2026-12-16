import { useId, useState } from "react";
import { CameraIcon, MessageSquareIcon, NetworkIcon, UsersIcon, XIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import type {
  AgentSwarmMessage,
  AgentSwarmScreenshot,
  AgentSwarmSnapshot,
  AgentSwarmThreadGroup,
  AgentSwarmWorker,
  AgentSwarmWorkerState,
} from "@harpia/shared/agentSwarm";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

type SwarmTab = "overview" | "roster" | "board" | "screenshots";

function normalizeChannelName(channel: string): string {
  return channel.replace(/^#+/, "").trim();
}

function fileBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.at(-1) ?? filePath;
}

/** Static status dot so only the card header animates (max 1 spinner per card). */
function WorkerStatusDot({ state }: { readonly state: AgentSwarmWorkerState | undefined }) {
  const colorClass =
    state === "working"
      ? "bg-primary"
      : state === "killed"
        ? "bg-destructive"
        : state === "stopped"
          ? "bg-muted-foreground/40"
          : "bg-success-foreground/70";

  return (
    <span className="flex size-3 shrink-0 items-center justify-center">
      <span aria-hidden className={cn("size-2 rounded-full", colorClass)} />
    </span>
  );
}

function ThreadGroupCard({
  thread,
  workersByName,
  tasks,
}: {
  readonly thread: AgentSwarmThreadGroup;
  readonly workersByName: ReadonlyMap<string, AgentSwarmWorker>;
  readonly tasks: Readonly<Record<string, string>>;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 p-2.5 text-xs">
      <div className="min-w-0">
        <div className="truncate font-medium text-foreground">{thread.title}</div>
        {thread.goal ? (
          <p className="mt-0.5 text-2xs text-muted-foreground [overflow-wrap:anywhere]">
            {thread.goal}
          </p>
        ) : null}
      </div>
      {thread.tasks.length > 0 ? (
        <div className="flex flex-col gap-1">
          {thread.tasks.map((workerName) => {
            const worker = workersByName.get(workerName);
            const taskSummary =
              (Object.hasOwn(tasks, workerName) ? tasks[workerName] : undefined) ?? worker?.task;
            return (
              <div
                key={workerName}
                className="flex min-w-0 items-start gap-1.5 rounded border border-border/60 bg-card/80 px-2 py-1"
              >
                <span className="mt-0.5 flex shrink-0 items-center">
                  <WorkerStatusDot state={worker?.state} />
                </span>
                <span className="shrink-0 font-mono text-2xs font-medium text-foreground">
                  {workerName}
                </span>
                {taskSummary ? (
                  <span className="min-w-0 flex-1 text-2xs text-muted-foreground [overflow-wrap:anywhere]">
                    {taskSummary}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function RosterWorkerRow({
  worker,
  taskFallback,
}: {
  readonly worker: AgentSwarmWorker;
  readonly taskFallback: string | undefined;
}) {
  const gt = useGT();
  const stateLabel =
    worker.state === "working"
      ? gt({ context: "swarm worker status" })`working`
      : worker.state === "waiting"
        ? gt({ context: "swarm worker status" })`waiting`
        : worker.state === "stopped"
          ? gt({ context: "swarm worker status" })`stopped`
          : gt({ context: "swarm worker status" })`killed`;
  const taskSummary = worker.task ?? taskFallback;

  return (
    <div className="flex min-w-0 items-start gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs">
      <span className="mt-0.5 flex shrink-0 items-center">
        <WorkerStatusDot state={worker.state} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <SharedTooltipTrigger
            render={<span className="truncate font-medium text-foreground" />}
            label={worker.name}
          >
            {worker.name}
          </SharedTooltipTrigger>
          {worker.model ? (
            <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground">
              {worker.model}
            </span>
          ) : null}
        </div>
        {taskSummary ? (
          <p className="mt-0.5 line-clamp-2 text-2xs text-muted-foreground [overflow-wrap:anywhere]">
            {taskSummary}
          </p>
        ) : null}
      </div>
      <span
        className={cn(
          "ml-auto shrink-0 font-mono text-2xs",
          worker.state === "killed"
            ? "text-destructive"
            : worker.state === "working"
              ? "text-primary"
              : "text-muted-foreground",
        )}
      >
        {stateLabel}
      </span>
    </div>
  );
}

function BoardMessageRow({ message }: { readonly message: AgentSwarmMessage }) {
  const normalizedChannel = message.channel ? normalizeChannelName(message.channel) : null;

  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-md border border-border/60 bg-muted/15 px-2.5 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-1.5 text-2xs">
        <span className="truncate font-medium text-foreground">
          {message.sender ?? <T>System</T>}
        </span>
        {normalizedChannel ? (
          <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground">
            #{normalizedChannel}
          </span>
        ) : null}
        {message.timestamp ? (
          <span className="ml-auto shrink-0 font-mono text-3xs tabular-nums text-muted-foreground/80">
            {message.timestamp}
          </span>
        ) : null}
      </div>
      <p className="whitespace-pre-wrap text-xs text-foreground/90 [overflow-wrap:anywhere]">
        {message.body}
      </p>
    </div>
  );
}

function ScreenshotTimelineRow({ screenshot }: { readonly screenshot: AgentSwarmScreenshot }) {
  const basename = fileBasename(screenshot.path);

  return (
    <div className="flex min-w-0 items-start gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs">
      <CameraIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="text-foreground [overflow-wrap:anywhere]">{screenshot.caption}</p>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
          {screenshot.workerName ? (
            <span className="font-mono text-foreground/80">{screenshot.workerName}</span>
          ) : null}
          <SharedTooltipTrigger
            render={
              <span className="min-w-0 truncate rounded bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground" />
            }
            label={screenshot.path}
          >
            {basename}
          </SharedTooltipTrigger>
        </div>
      </div>
    </div>
  );
}

export function AgentSwarmCard({ swarm }: { readonly swarm: AgentSwarmSnapshot }) {
  const gt = useGT();
  const idPrefix = useId();
  const isRunning = swarm.state === "running";
  const isFailed = swarm.state === "failed";
  const [selectedTab, setSelectedTab] = useState<SwarmTab | null>(null);
  const [selectedChannel, setSelectedChannel] = useState<string | null>(null);

  const workersByName = new Map<string, AgentSwarmWorker>(
    swarm.workers.map((worker) => [worker.name, worker] as const),
  );
  const workingCount = swarm.workers.filter((worker) => worker.state === "working").length;
  const totalWorkers = swarm.workers.length;

  const channelSet = new Set<string>();
  const channels: Array<string> = [];
  for (const rawChannel of swarm.channels) {
    const normalized = normalizeChannelName(rawChannel);
    if (normalized && !channelSet.has(normalized)) {
      channelSet.add(normalized);
      channels.push(normalized);
    }
  }
  for (const message of swarm.messages) {
    if (!message.channel) continue;
    const normalized = normalizeChannelName(message.channel);
    if (normalized && !channelSet.has(normalized)) {
      channelSet.add(normalized);
      channels.push(normalized);
    }
  }

  const taskEntries = Object.entries(swarm.tasks);
  const groupedTaskKeys = new Set(swarm.threads.flatMap((thread) => thread.tasks));
  const ungroupedTasks = taskEntries.filter(([name]) => !groupedTaskKeys.has(name));

  const hasOverview =
    swarm.threads.length > 0 || taskEntries.length > 0 || swarm.goal !== undefined;
  const hasRoster = swarm.workers.length > 0;
  const hasBoard = swarm.messages.length > 0 || channels.length > 0;
  const hasScreenshots = swarm.screenshots.length > 0;

  const availableTabs: Array<SwarmTab> = [];
  if (hasOverview) availableTabs.push("overview");
  if (hasRoster || availableTabs.length === 0) availableTabs.push("roster");
  if (hasBoard) availableTabs.push("board");
  if (hasScreenshots) availableTabs.push("screenshots");

  const defaultTab: SwarmTab = availableTabs[0] ?? "roster";
  const activeTab: SwarmTab =
    selectedTab !== null && availableTabs.includes(selectedTab) ? selectedTab : defaultTab;

  const activeChannel =
    selectedChannel !== null && channels.includes(selectedChannel) ? selectedChannel : null;
  const visibleMessages =
    activeChannel === null
      ? swarm.messages
      : swarm.messages.filter(
          (message) =>
            message.channel !== undefined &&
            normalizeChannelName(message.channel) === activeChannel,
        );

  const seenMessageKeys = new Map<string, number>();
  const keyedMessages = visibleMessages.map((message) => {
    const baseKey = `${message.timestamp ?? ""}:${message.sender ?? ""}:${message.channel ?? ""}:${message.body}`;
    const count = (seenMessageKeys.get(baseKey) ?? 0) + 1;
    seenMessageKeys.set(baseKey, count);
    return { key: count === 1 ? baseKey : `${baseKey}#${count}`, message };
  });

  const seenScreenshotKeys = new Map<string, number>();
  const keyedScreenshots = swarm.screenshots.map((screenshot) => {
    const baseKey = `${screenshot.path}:${screenshot.workerName ?? ""}:${screenshot.caption}`;
    const count = (seenScreenshotKeys.get(baseKey) ?? 0) + 1;
    seenScreenshotKeys.set(baseKey, count);
    return { key: count === 1 ? baseKey : `${baseKey}#${count}`, screenshot };
  });

  const headerTitle = swarm.title || swarm.goal?.title || gt`Swarm`;
  const stateLabel = isRunning
    ? gt({ context: "swarm status" })`Running`
    : isFailed
      ? gt({ context: "swarm status" })`Failed`
      : gt({ context: "swarm status" })`Completed`;
  const panelId = `${idPrefix}-panel`;

  return (
    <div
      data-agent-swarm-card=""
      data-swarm-state={swarm.state}
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-card font-sans text-sm"
    >
      {/* Header: single animated spinner max per card */}
      <div className="flex min-w-0 items-center gap-2 border-b border-border/80 bg-muted/30 px-3 py-2">
        <span
          className={cn(
            "flex size-4 shrink-0 items-center justify-center",
            isRunning && "text-primary",
          )}
        >
          {isRunning ? (
            <Spinner size="sm" aria-hidden />
          ) : isFailed ? (
            <XIcon aria-hidden className="size-3.5 text-destructive" />
          ) : (
            <NetworkIcon aria-hidden className="size-3.5 text-success-foreground" />
          )}
        </span>
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate font-medium text-foreground" />}
          label={headerTitle}
        >
          {headerTitle}
        </SharedTooltipTrigger>
        <div className="ml-auto flex shrink-0 items-center gap-2 text-xs tabular-nums text-muted-foreground">
          {totalWorkers > 0 ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-2xs",
                workingCount > 0
                  ? "border-primary/30 bg-primary/10 text-primary"
                  : "border-transparent bg-muted text-foreground",
              )}
            >
              <UsersIcon
                aria-hidden
                className={cn(
                  "size-3",
                  workingCount > 0 ? "text-primary" : "text-muted-foreground",
                )}
              />
              <span>
                {workingCount}/{totalWorkers}
              </span>
            </span>
          ) : null}
          <span>{stateLabel}</span>
        </div>
      </div>

      {/* Goal banner */}
      {swarm.goal ? (
        <div className="border-b border-border/70 bg-muted/15 px-3 py-2 text-xs">
          <div className="font-medium text-foreground [overflow-wrap:anywhere]">
            {swarm.goal.title}
          </div>
          {swarm.goal.line ? (
            <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">
              {swarm.goal.line}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Interactive tab bar */}
      <div
        role="tablist"
        aria-label={gt`Swarm sections`}
        className="flex min-w-0 flex-wrap items-center gap-1 border-b border-border/70 bg-muted/20 px-2 py-1.5"
        onKeyDown={(event) => {
          if (
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.nativeEvent.isComposing
          ) {
            return;
          }
          const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
          const current = Array.from(buttons).findIndex((button) => button === event.target);
          if (current < 0) return;
          const count = availableTabs.length;
          const next =
            event.key === "ArrowRight"
              ? (current + 1) % count
              : event.key === "ArrowLeft"
                ? (current + count - 1) % count
                : event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? count - 1
                    : -1;
          if (next < 0) return;
          event.preventDefault();
          const nextTab = availableTabs[next];
          if (nextTab) setSelectedTab(nextTab);
          buttons[next]?.focus();
        }}
      >
        {availableTabs.includes("overview") ? (
          <button
            id={`${idPrefix}-tab-overview`}
            type="button"
            role="tab"
            aria-selected={activeTab === "overview"}
            aria-controls={panelId}
            tabIndex={activeTab === "overview" ? 0 : -1}
            onClick={() => setSelectedTab("overview")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              activeTab === "overview"
                ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            <span>
              <T>Overview</T>
            </span>
            {swarm.threads.length > 0 ? (
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                {swarm.threads.length}
              </span>
            ) : null}
          </button>
        ) : null}

        {availableTabs.includes("roster") ? (
          <button
            id={`${idPrefix}-tab-roster`}
            type="button"
            role="tab"
            aria-selected={activeTab === "roster"}
            aria-controls={panelId}
            tabIndex={activeTab === "roster" ? 0 : -1}
            onClick={() => setSelectedTab("roster")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              activeTab === "roster"
                ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            <span>
              <T>Roster</T>
            </span>
            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
              {swarm.workers.length}
            </span>
          </button>
        ) : null}

        {availableTabs.includes("board") ? (
          <button
            id={`${idPrefix}-tab-board`}
            type="button"
            role="tab"
            aria-selected={activeTab === "board"}
            aria-controls={panelId}
            tabIndex={activeTab === "board" ? 0 : -1}
            onClick={() => setSelectedTab("board")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              activeTab === "board"
                ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            <MessageSquareIcon aria-hidden className="size-3 shrink-0" />
            <span>
              <T>Board</T>
            </span>
            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
              {swarm.messages.length}
            </span>
          </button>
        ) : null}

        {availableTabs.includes("screenshots") ? (
          <button
            id={`${idPrefix}-tab-screenshots`}
            type="button"
            role="tab"
            aria-selected={activeTab === "screenshots"}
            aria-controls={panelId}
            tabIndex={activeTab === "screenshots" ? 0 : -1}
            onClick={() => setSelectedTab("screenshots")}
            className={cn(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              activeTab === "screenshots"
                ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            <CameraIcon aria-hidden className="size-3 shrink-0" />
            <span>
              <T>Screenshots</T>
            </span>
            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
              {swarm.screenshots.length}
            </span>
          </button>
        ) : null}
      </div>

      {/* Tab panel */}
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`${idPrefix}-tab-${activeTab}`}
        className="flex min-w-0 flex-col gap-2 p-3"
      >
        {activeTab === "overview" ? (
          swarm.threads.length > 0 || ungroupedTasks.length > 0 ? (
            <div className="flex flex-col gap-2">
              {swarm.threads.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {swarm.threads.map((thread) => (
                    <ThreadGroupCard
                      key={thread.id}
                      thread={thread}
                      workersByName={workersByName}
                      tasks={swarm.tasks}
                    />
                  ))}
                </div>
              ) : null}
              {ungroupedTasks.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {ungroupedTasks.map(([workerName, taskSummary]) => {
                    const worker = workersByName.get(workerName);
                    return (
                      <div
                        key={workerName}
                        className="flex min-w-0 items-start gap-1.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs"
                      >
                        <span className="mt-0.5 flex shrink-0 items-center">
                          <WorkerStatusDot state={worker?.state} />
                        </span>
                        <span className="shrink-0 font-mono text-2xs font-medium text-foreground">
                          {workerName}
                        </span>
                        <span className="min-w-0 flex-1 text-2xs text-muted-foreground [overflow-wrap:anywhere]">
                          {taskSummary}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {isRunning ? <T>Coordinating swarm threads…</T> : <T>No thread groups recorded.</T>}
            </p>
          )
        ) : null}

        {activeTab === "roster" ? (
          swarm.workers.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {swarm.workers.map((worker) => (
                <RosterWorkerRow
                  key={worker.name}
                  worker={worker}
                  taskFallback={
                    Object.hasOwn(swarm.tasks, worker.name) ? swarm.tasks[worker.name] : undefined
                  }
                />
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {isRunning ? <T>Waiting for workers to join…</T> : <T>No workers recorded.</T>}
            </p>
          )
        ) : null}

        {activeTab === "board" ? (
          <div className="flex min-w-0 flex-col gap-2">
            {channels.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  aria-pressed={activeChannel === null}
                  onClick={() => setSelectedChannel(null)}
                  className={cn(
                    "cursor-pointer rounded-full border px-2 py-0.5 text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    activeChannel === null
                      ? "border-primary/40 bg-primary/15 font-medium text-primary"
                      : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                  )}
                >
                  <T>All</T>
                </button>
                {channels.map((channel) => (
                  <button
                    key={channel}
                    type="button"
                    aria-pressed={activeChannel === channel}
                    onClick={() => setSelectedChannel(channel)}
                    className={cn(
                      "cursor-pointer rounded-full border px-2 py-0.5 font-mono text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      activeChannel === channel
                        ? "border-primary/40 bg-primary/15 font-medium text-primary"
                        : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                    )}
                  >
                    #{channel}
                  </button>
                ))}
              </div>
            ) : null}
            {keyedMessages.length > 0 ? (
              <div className="flex max-h-72 flex-col gap-1.5 overflow-auto">
                {keyedMessages.map(({ key, message }) => (
                  <BoardMessageRow key={key} message={message} />
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {activeChannel ? (
                  <T>
                    No messages in #<Var>{activeChannel}</Var>.
                  </T>
                ) : (
                  <T>No board messages yet.</T>
                )}
              </p>
            )}
          </div>
        ) : null}

        {activeTab === "screenshots" ? (
          keyedScreenshots.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {keyedScreenshots.map(({ key, screenshot }) => (
                <ScreenshotTimelineRow key={key} screenshot={screenshot} />
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>No screenshots captured.</T>
            </p>
          )
        ) : null}
      </div>
    </div>
  );
}
