import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as WakaTimeService from "./WakaTimeService.ts";

/**
 * Emits throttled WakaTime `ai coding` heartbeats when agent runs start or finish,
 * while WakaTime tracking and `trackAgentActivity` are enabled.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const wakatime = yield* WakaTimeService.WakaTimeService;

  const handleRunActivity = Effect.fn("WakaTimeActivityWorker.handleRunActivity")(function* (
    threadId: ThreadId,
    isWrite: boolean,
  ) {
    const snapshot = yield* wakatime.getSnapshot();
    if (!snapshot.config.enabled || !snapshot.config.trackAgentActivity) {
      return;
    }
    const thread = yield* projections.getThread(threadId);
    const entity = thread.worktreePath ?? `thread:${thread.id}`;
    yield* wakatime.recordHeartbeat({
      entity,
      project: thread.projectId,
      ...(thread.branch === null ? {} : { branch: thread.branch }),
      category: "ai coding",
      isWrite,
    });
  });

  const start = Effect.fn("WakaTimeActivityWorker.start")(function* () {
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (
          event.type !== "run.updated" ||
          (event.payload.status !== "running" && event.payload.status !== "completed")
        ) {
          return Effect.void;
        }
        return handleRunActivity(event.threadId, event.payload.status === "completed").pipe(
          Effect.catch((cause) =>
            Effect.logDebug("WakaTime activity heartbeat skipped", { cause }),
          ),
        );
      }),
    );
  });

  return { start };
});
