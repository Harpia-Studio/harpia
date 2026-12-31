import type { EnvironmentThreadShell } from "@harpia/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import { computeHomePulse, selectNextAttentionThread } from "./home-attention";

const NOW = "2026-12-30T19:00:00.000Z";

function makeThread(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make(id),
    projectId: ProjectId.make("proj-1"),
    title: `Thread ${id}`,
    archivedAt: null,
    createdAt: "2026-12-30T18:00:00.000Z",
    updatedAt: "2026-12-30T18:50:00.000Z",
    lastVisitedAt: "2026-12-30T18:40:00.000Z",
    settledOverride: null,
    snoozedUntil: null,
    snoozedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    latestRun: null,
    blockedOnThreadWait: false,
    connectionPhase: "connected",
    remoteWorking: false,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

describe("home-attention", () => {
  it("prioritizes approval > input > failed > done and separates working threads", () => {
    const working = makeThread("work", {
      runtime: {
        status: "running",
        lastError: null,
        lastErrorClass: null,
      } as EnvironmentThreadShell["runtime"],
      updatedAt: "2026-12-30T18:59:00.000Z",
    });
    const done = makeThread("done", {
      latestRun: {
        status: "completed",
        completedAt: "2026-12-30T18:55:00.000Z",
      } as EnvironmentThreadShell["latestRun"],
    });
    const failed = makeThread("fail", {
      runtime: {
        status: "failed",
        lastError: "Exit code 1",
        lastErrorClass: "unknown",
      } as EnvironmentThreadShell["runtime"],
      latestRun: {
        status: "failed",
        completedAt: "2026-12-30T18:54:00.000Z",
      } as EnvironmentThreadShell["latestRun"],
    });
    const input = makeThread("input", {
      hasPendingUserInput: true,
      updatedAt: "2026-12-30T18:52:00.000Z",
    });
    const approval = makeThread("approve", {
      hasPendingApprovals: true,
      updatedAt: "2026-12-30T18:51:00.000Z",
    });

    const pulse = computeHomePulse([working, done, failed, input, approval], NOW);
    expect(pulse.attention.map((item) => [item.thread.id, item.kind])).toEqual([
      ["approve", "approval"],
      ["input", "input"],
      ["fail", "failed"],
      ["done", "done"],
    ]);
    expect(pulse.urgentCount).toBe(3);
    expect(pulse.doneCount).toBe(1);
    expect(pulse.workingCount).toBe(1);
    expect(pulse.attention[2]?.errorSnippet).toBe("Exit code 1");
  });

  it("selects the next highest-urgency thread outside the current thread", () => {
    const approval = makeThread("approve", { hasPendingApprovals: true });
    const input = makeThread("input", { hasPendingUserInput: true });

    const fromApproval = selectNextAttentionThread([approval, input], "env-1:approve", NOW);
    expect(fromApproval.next?.thread.id).toBe("input");
    expect(fromApproval.remainingCount).toBe(1);

    const fromOther = selectNextAttentionThread([approval, input], "env-1:other", NOW);
    expect(fromOther.next?.thread.id).toBe("approve");
    expect(fromOther.remainingCount).toBe(2);
  });

  it("includes seen finished threads in Done ordered after unseen completions with reply previews", () => {
    const unseenDone = makeThread("unseen", {
      latestRun: {
        status: "completed",
        completedAt: "2026-12-30T18:50:00.000Z",
      } as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-30T18:40:00.000Z",
      latestVisibleMessage: {
        id: MessageId.make("m-1"),
        role: "assistant",
        text: "**All 24 tests passed** on Android 16.",
        updatedAt: DateTime.makeUnsafe("2026-12-30T18:50:00.000Z"),
      },
    });
    const seenFinished = makeThread("seen", {
      latestRun: {
        status: "completed",
        completedAt: "2026-12-30T18:55:00.000Z",
      } as EnvironmentThreadShell["latestRun"],
      lastVisitedAt: "2026-12-30T18:56:00.000Z",
    });
    const settled = makeThread("settled", {
      settledOverride: "settled",
      latestRun: {
        status: "completed",
        completedAt: "2026-12-30T18:57:00.000Z",
      } as EnvironmentThreadShell["latestRun"],
    });

    const pulse = computeHomePulse([seenFinished, settled, unseenDone], NOW);
    expect(pulse.attention.map((item) => item.thread.id)).toEqual(["unseen"]);
    expect(pulse.done.map((item) => [item.thread.id, item.kind])).toEqual([
      ["unseen", "done"],
      ["seen", "ready"],
    ]);
    expect(pulse.doneCount).toBe(2);
    expect(pulse.done[0]?.previewSnippet).toBe("All 24 tests passed on Android 16.");
  });
});
