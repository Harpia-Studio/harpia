import type {
  OrchestrationV2DomainEvent,
  ProjectId,
  ThreadId,
  WakaTimeHeartbeatSource,
  WakaTimeRecordHeartbeatInput,
} from "@harpia/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { resolveWakaTimeTarget } from "./WakaTimeProjectResolver.ts";
import {
  type WakaTimeActiveProjectContext,
  evaluateActivePriority,
  resolvePriorityTier,
} from "./WakaTimeRelay.ts";
import * as WakaTimeService from "./WakaTimeService.ts";

const SCHEDULER_TICK = Duration.seconds(30);
const LAST_ENTITY_TTL_MS = 60 * 60_000;

interface ThreadLastEntity {
  readonly entity: string;
  readonly project: string | null;
  readonly projectRootCount: number | null;
  readonly language: string | null;
  readonly updatedAtMs: number;
}

/** Emits repo-accurate WakaTime heartbeats on agent events and 30s ticks for active non-settled chats. */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const wakatime = yield* WakaTimeService.WakaTimeService;

  const lastEntityByThread = new Map<ThreadId, ThreadLastEntity>();

  const rememberThreadEntity = (
    threadId: ThreadId,
    entry: Omit<ThreadLastEntity, "updatedAtMs">,
    nowMs: number,
  ): void => {
    lastEntityByThread.set(threadId, { ...entry, updatedAtMs: nowMs });
    if (lastEntityByThread.size > 256) {
      const oldest = lastEntityByThread.keys().next().value;
      if (oldest !== undefined) lastEntityByThread.delete(oldest);
    }
  };

  const getRecentThreadEntity = (threadId: ThreadId, nowMs: number): ThreadLastEntity | null => {
    const existing = lastEntityByThread.get(threadId);
    if (!existing) return null;
    if (nowMs - existing.updatedAtMs > LAST_ENTITY_TTL_MS) {
      lastEntityByThread.delete(threadId);
      return null;
    }
    return existing;
  };

  const resolveProjectRoot = Effect.fn("WakaTimeActivityWorker.resolveProjectRoot")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projectStore
      .get(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(project) ? project.value.workspaceRoot : null;
  });

  const emitForThread = Effect.fn("WakaTimeActivityWorker.emitForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly entityPath?: string | null;
    readonly category: WakaTimeRecordHeartbeatInput["category"];
    readonly isWrite: boolean;
    readonly source: WakaTimeHeartbeatSource;
  }) {
    const snapshot = yield* wakatime.getSnapshot();
    if (!snapshot.config.enabled) return;
    if (
      (input.source === "agent" || input.source === "file") &&
      !snapshot.config.trackAgentActivity
    ) {
      return;
    }

    const thread = yield* projections
      .findThread(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!thread || thread.archivedAt !== null) return;

    const projectWorkspaceRoot = yield* resolveProjectRoot(thread.projectId);
    const nowMs = yield* Clock.currentTimeMillis;

    const explicitEntity = input.entityPath?.trim() || null;
    const remembered = explicitEntity ? null : getRecentThreadEntity(input.threadId, nowMs);

    const target = resolveWakaTimeTarget({
      entityPath: explicitEntity ?? remembered?.entity ?? null,
      worktreePath: thread.worktreePath,
      projectWorkspaceRoot,
    });
    if (!target || !target.project) return;

    if (explicitEntity) {
      rememberThreadEntity(
        input.threadId,
        {
          entity: target.entity,
          project: target.project,
          projectRootCount: target.projectRootCount,
          language: target.language,
        },
        nowMs,
      );
    }

    yield* wakatime.recordHeartbeat(
      {
        entity: target.entity,
        project: target.project,
        ...(target.workspaceProject !== null ? { workspaceProject: target.workspaceProject } : {}),
        ...(target.projectRootCount !== null ? { projectRootCount: target.projectRootCount } : {}),
        ...(thread.branch === null ? {} : { branch: thread.branch }),
        ...(target.language === null ? {} : { language: target.language }),
        ...(input.category === undefined ? {} : { category: input.category }),
        isWrite: input.isWrite,
        source: input.source,
      },
      { flush: false },
    );
  });

  const collectActiveOpenChats = Effect.fn("WakaTimeActivityWorker.collectActiveOpenChats")(
    function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const [activeThreads, allProjects] = yield* Effect.all([
        projections.listActiveThreads().pipe(Effect.orElseSucceed(() => [])),
        projectStore.list().pipe(Effect.orElseSucceed(() => [])),
      ]);

      const workspaceByProjectId = new Map<ProjectId, string>();
      for (const project of allProjects) {
        workspaceByProjectId.set(project.projectId, project.workspaceRoot);
      }

      const unsettledThreads = activeThreads.filter((entry) => {
        if (entry.lineage?.relationshipToParent === "subagent") return false;
        if (entry.settledOverride === "settled") return false;
        if (entry.settledAt !== null) return false;
        if (entry.snoozedUntil !== null && entry.snoozedUntil !== undefined) {
          const snoozeMs = DateTime.toEpochMillis(entry.snoozedUntil);
          if (Number.isFinite(snoozeMs) && snoozeMs > nowMs) return false;
        }
        return true;
      });

      const resolved: Array<{
        readonly entity: string;
        readonly project: string;
        readonly workspaceProject: string | null;
        readonly projectRootCount: number | null;
        readonly branch: string | null;
        readonly language: string | null;
      }> = [];

      for (const entry of unsettledThreads) {
        const shell = yield* projections
          .getThreadShell(entry.id)
          .pipe(Effect.orElseSucceed(() => null));
        if (!shell || shell.archivedAt !== null) continue;
        if (shell.settledOverride === "settled" || shell.settledAt !== null) continue;

        const projectWorkspaceRoot = workspaceByProjectId.get(shell.projectId) ?? null;
        const remembered = getRecentThreadEntity(shell.id, nowMs);
        const target = resolveWakaTimeTarget({
          entityPath: remembered?.entity ?? null,
          worktreePath: shell.worktreePath,
          projectWorkspaceRoot,
        });
        if (!target || !target.project) continue;

        resolved.push({
          entity: target.entity,
          project: target.project,
          workspaceProject: target.workspaceProject,
          projectRootCount: target.projectRootCount,
          branch: shell.branch,
          language: target.language,
        });
      }

      return resolved;
    },
  );

  const syncActiveContexts = Effect.fn("WakaTimeActivityWorker.syncActiveContexts")(function* () {
    const snapshot = yield* wakatime.getSnapshot();
    if (!snapshot.config.enabled) {
      yield* wakatime.setActiveProjects([]);
      return;
    }
    const openChats = yield* collectActiveOpenChats();
    const contexts: Array<WakaTimeActiveProjectContext> = openChats.map((chat) => ({
      project: chat.project,
      workspaceProject: chat.workspaceProject,
    }));
    yield* wakatime.setActiveProjects(contexts);
  });

  const runPeriodicTick = Effect.fn("WakaTimeActivityWorker.runPeriodicTick")(function* () {
    const snapshot = yield* wakatime.getSnapshot();
    if (!snapshot.config.enabled) {
      yield* wakatime.setActiveProjects([]);
      return;
    }

    // 1. Refresh active open-chat contexts first so priority suppression is always accurate.
    const openChats = yield* collectActiveOpenChats();
    const activeContexts: Array<WakaTimeActiveProjectContext> = openChats.map((chat) => ({
      project: chat.project,
      workspaceProject: chat.workspaceProject,
    }));
    yield* wakatime.setActiveProjects(activeContexts);

    // 2. Enqueue solid heartbeats for open, non-settled chats (filtered by active priority tier)
    //    without firing a separate HTTP request per chat.
    let enqueuedOpenChat = false;
    if (snapshot.config.trackOpenChats) {
      const priorityRules = snapshot.config.priorityProjects;
      const priorityEval = evaluateActivePriority(priorityRules, activeContexts);
      const seenTargets = new Set<string>();

      for (const chat of openChats) {
        if (priorityEval.winningTier !== null) {
          const tier = resolvePriorityTier(priorityRules, [chat.project, chat.workspaceProject]);
          if (tier === null || tier.tier > priorityEval.winningTier) {
            continue;
          }
        }

        const dedupTarget = `${chat.project}\0${chat.entity}`;
        if (seenTargets.has(dedupTarget)) continue;
        seenTargets.add(dedupTarget);
        enqueuedOpenChat = true;

        yield* wakatime
          .recordHeartbeat(
            {
              entity: chat.entity,
              project: chat.project,
              ...(chat.workspaceProject !== null
                ? { workspaceProject: chat.workspaceProject }
                : {}),
              ...(chat.projectRootCount !== null
                ? { projectRootCount: chat.projectRootCount }
                : {}),
              ...(chat.branch === null ? {} : { branch: chat.branch }),
              ...(chat.language === null ? {} : { language: chat.language }),
              category: "ai coding",
              isWrite: false,
              source: "active_chat",
            },
            { flush: false },
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logDebug("WakaTime open-chat heartbeat skipped", { cause }),
            ),
          );
      }
    }

    // 3. Flush queued heartbeats (offline backlog + batched agent/chat events) in one bulk pass,
    //    respecting WakaTime 429 exponential backoff.
    if (snapshot.status.pendingQueueCount > 0 || enqueuedOpenChat) {
      yield* wakatime
        .flushQueue({ force: false })
        .pipe(
          Effect.catch((cause) =>
            Effect.logDebug("WakaTime periodic queue flush skipped", { cause }),
          ),
        );
    }

    // 4. Periodically refresh today's coding total (service enforces 2-minute TTL cache).
    if (snapshot.config.hasCredential) {
      yield* wakatime
        .refreshToday({ force: false })
        .pipe(
          Effect.catch((cause) => Effect.logDebug("WakaTime today refresh skipped", { cause })),
        );
    }
  });

  const handleDomainEvent = Effect.fn("WakaTimeActivityWorker.handleDomainEvent")(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (
      event.type === "thread.created" ||
      event.type === "thread.archived" ||
      event.type === "thread.unarchived" ||
      event.type === "thread.deleted" ||
      event.type === "thread.settled" ||
      event.type === "thread.unsettled" ||
      event.type === "thread.snoozed" ||
      event.type === "thread.unsnoozed"
    ) {
      yield* syncActiveContexts();
      return;
    }
    if (event.type === "turn-item.updated") {
      if (event.payload.type === "file_change") {
        const paths = new Set<string>();
        if (event.payload.fileName.trim().length > 0) {
          paths.add(event.payload.fileName.trim());
        }
        for (const change of event.payload.changes ?? []) {
          if (change.path.trim().length > 0) {
            paths.add(change.path.trim());
          }
        }
        for (const filePath of paths) {
          yield* emitForThread({
            threadId: event.threadId,
            entityPath: filePath,
            category: "ai coding",
            isWrite: true,
            source: "file",
          });
        }
        return;
      }

      if (event.payload.type === "command_execution") {
        yield* emitForThread({
          threadId: event.threadId,
          category: "building",
          isWrite: false,
          source: "agent",
        });
        return;
      }
      return;
    }

    if (
      event.type === "run.updated" &&
      (event.payload.status === "running" || event.payload.status === "completed")
    ) {
      yield* emitForThread({
        threadId: event.threadId,
        category: "ai coding",
        isWrite: event.payload.status === "completed",
        source: "agent",
      });
      return;
    }

    if (event.type === "message.updated" && event.payload.role === "user") {
      yield* emitForThread({
        threadId: event.threadId,
        category: "ai coding",
        isWrite: false,
        source: "active_chat",
      });
    }
  });

  const start = Effect.fn("WakaTimeActivityWorker.start")(function* () {
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        handleDomainEvent(event).pipe(
          Effect.catch((cause) =>
            Effect.logDebug("WakaTime activity heartbeat skipped", { cause }),
          ),
        ),
      ),
    );

    yield* forkParked(
      runPeriodicTick().pipe(
        Effect.catch((cause) => Effect.logDebug("WakaTime periodic tick failed", { cause })),
        Effect.repeat(Schedule.spaced(SCHEDULER_TICK)),
      ),
    );
  });

  return { start, runPeriodicTick, handleDomainEvent };
});
