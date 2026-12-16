import type { OrchestrationV2ThreadShell } from "@harpia/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDefaultScopeName,
  buildProjectNameMap,
  buildTelemetrySessionList,
  formatCompactRelativeTime,
} from "./usageSessions.logic";

function makeThread(
  overrides: Omit<Partial<OrchestrationV2ThreadShell>, "id" | "projectId"> & {
    readonly id: string;
    readonly title: string;
    readonly projectId: string;
    readonly updatedAtMs: number;
  },
): OrchestrationV2ThreadShell {
  const updatedAt = DateTime.makeUnsafe(overrides.updatedAtMs);
  return {
    id: overrides.id,
    projectId: overrides.projectId,
    title: overrides.title,
    activeRunId: overrides.activeRunId ?? null,
    activityRunStatus: overrides.activityRunStatus ?? null,
    archivedAt: overrides.archivedAt ?? null,
    settledAt: overrides.settledAt ?? null,
    settledOverride: overrides.settledOverride ?? null,
    deletedAt: overrides.deletedAt ?? null,
    latestRunCompletedAt: overrides.latestRunCompletedAt ?? null,
    latestRunStartedAt: overrides.latestRunStartedAt ?? null,
    latestRunRequestedAt: overrides.latestRunRequestedAt ?? null,
    latestUserMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: updatedAt,
    updatedAt,
  } as unknown as OrchestrationV2ThreadShell;
}

describe("usageSessions.logic", () => {
  const projectNames = buildProjectNameMap(
    [
      { id: "proj-harpia", environmentId: "env-1", title: "harpia" },
      { id: "proj-bidchex", environmentId: "env-1", title: "bidchex-repos" },
      { id: "proj-other", environmentId: "env-2", title: "other-env" },
    ],
    "env-1",
  );

  it("groups active/running sessions first and sorts history in reverse chronological order", () => {
    const tOldHistory = makeThread({
      id: "t-old",
      title: "Old settled task",
      projectId: "proj-harpia",
      updatedAtMs: 1_000,
      settledAt: DateTime.makeUnsafe(1_000),
    });
    const tRecentHistory = makeThread({
      id: "t-recent-hist",
      title: "Recent settled task",
      projectId: "proj-harpia",
      updatedAtMs: 5_000,
      settledAt: DateTime.makeUnsafe(5_000),
    });
    const tActiveIdle = makeThread({
      id: "t-active-idle",
      title: "Atel Repo Purpose",
      projectId: "proj-harpia",
      updatedAtMs: 9_000,
    });
    const tRunning = makeThread({
      id: "t-running",
      title: "CASA Security Assessment",
      projectId: "proj-bidchex",
      updatedAtMs: 7_000,
      activeRunId: "run-1" as unknown as OrchestrationV2ThreadShell["activeRunId"],
    });
    const tDeleted = makeThread({
      id: "t-deleted",
      title: "Deleted thread",
      projectId: "proj-harpia",
      updatedAtMs: 10_000,
      deletedAt: DateTime.makeUnsafe(10_000),
    });

    const grouped = buildTelemetrySessionList(
      [tOldHistory, tActiveIdle, tDeleted, tRunning, tRecentHistory],
      projectNames,
      "",
    );

    expect(grouped.active.map((item) => item.id)).toEqual(["t-running", "t-active-idle"]);
    expect(grouped.history.map((item) => item.id)).toEqual(["t-recent-hist", "t-old"]);
    expect(grouped.all.map((item) => item.id)).toEqual([
      "t-running",
      "t-active-idle",
      "t-recent-hist",
      "t-old",
    ]);
    expect(grouped.active[0]?.projectName).toBe("bidchex-repos");
    expect(grouped.active[0]?.isRunning).toBe(true);
  });

  it("searches sessions by title and project name case- and accent-insensitively", () => {
    const threads = [
      makeThread({
        id: "t-1",
        title: "Integração Linear e Tarefas",
        projectId: "proj-harpia",
        updatedAtMs: 3_000,
      }),
      makeThread({
        id: "t-2",
        title: "Conectar Gmail ao Harpia",
        projectId: "proj-bidchex",
        updatedAtMs: 2_000,
      }),
    ];

    const byAccentlessTitle = buildTelemetrySessionList(
      threads,
      projectNames,
      "integracao tarefas",
    );
    expect(byAccentlessTitle.all.map((item) => item.id)).toEqual(["t-1"]);

    const byProject = buildTelemetrySessionList(threads, projectNames, "bidchex");
    expect(byProject.all.map((item) => item.id)).toEqual(["t-2"]);
  });

  it("formats compact relative times and builds safe default scope names", () => {
    const now = 1_700_000_000_000;
    expect(formatCompactRelativeTime(now - 20_000, now)).toBe("now");
    expect(formatCompactRelativeTime(now - 22 * 60_000, now)).toBe("22m");
    expect(formatCompactRelativeTime(now - 3 * 3600_000, now)).toBe("3h");
    expect(formatCompactRelativeTime(now - 2 * 86_400_000, now)).toBe("2d");

    expect(buildDefaultScopeName("My Project!", new Date("2026-12-16T11:45:00.000Z"))).toBe(
      "my-project-2026-12-16T11-45".toLowerCase(),
    );
  });
});
