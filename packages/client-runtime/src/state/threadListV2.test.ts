import { EnvironmentId, ProviderInstanceId } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  resolveThreadSwipeButtons,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("splits stopped and working threads inside each project folder with a collapsible Working sub-section", () => {
    const projectA = active!.projectId;
    const threads = [
      { ...working!, projectId: projectA },
      { ...active!, projectId: projectA },
    ];
    const groups = [
      {
        key: "folder-a",
        memberProjectRefs: [{ environmentId: active!.environmentId, projectId: projectA }],
      },
    ];

    const collapsedLayout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      projectFolders: {
        groups,
        collapsedKeys: new Set(),
        showAllKeys: new Set(),
        expandedWorkingKeys: new Set(),
      },
    });
    expect(collapsedLayout.workingShelfHeaderIndex).toBeNull();
    const collapsedRows = buildThreadListV2ListItems({
      ...collapsedLayout,
      pendingTasks: [],
    });
    expect(
      collapsedRows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type)),
    ).toEqual([
      "v2-project-folder",
      "v2-project-folder-finished",
      active!.id,
      "v2-project-folder-working",
    ]);

    const expandedLayout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      projectFolders: {
        groups,
        collapsedKeys: new Set(),
        showAllKeys: new Set(),
        expandedWorkingKeys: new Set(["folder-a"]),
      },
    });
    const expandedRows = buildThreadListV2ListItems({
      ...expandedLayout,
      pendingTasks: [],
    });
    expect(
      expandedRows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type)),
    ).toEqual([
      "v2-project-folder",
      "v2-project-folder-finished",
      active!.id,
      "v2-project-folder-working",
      working!.id,
    ]);

    // Collapsing Finished hides finished threads while keeping Working intact.
    const collapsedFinishedLayout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      projectFolders: {
        groups,
        collapsedKeys: new Set(),
        showAllKeys: new Set(),
        collapsedFinishedKeys: new Set(["folder-a"]),
        expandedWorkingKeys: new Set(["folder-a"]),
      },
    });
    const collapsedFinishedRows = buildThreadListV2ListItems({
      ...collapsedFinishedLayout,
      pendingTasks: [],
    });
    expect(
      collapsedFinishedRows.map((row) =>
        row.type === "v2-thread" ? row.item.thread.id : row.type,
      ),
    ).toEqual([
      "v2-project-folder",
      "v2-project-folder-finished",
      "v2-project-folder-working",
      working!.id,
    ]);

    // Single-state folder (only working): omits both status sub-headers and lists the thread directly.
    const workingOnlyLayout = buildThreadListV2Items({
      threads: [{ ...working!, projectId: projectA }],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      projectFolders: {
        groups,
        collapsedKeys: new Set(),
        showAllKeys: new Set(),
        expandedWorkingKeys: new Set(),
      },
    });
    const workingOnlyRows = buildThreadListV2ListItems({
      ...workingOnlyLayout,
      pendingTasks: [],
    });
    expect(
      workingOnlyRows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type)),
    ).toEqual(["v2-project-folder", working!.id]);
  });
});
