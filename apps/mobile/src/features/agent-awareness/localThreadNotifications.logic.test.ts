import { describe, expect, it } from "vite-plus/test";

import {
  buildAndroidLocalMonitorPayload,
  createLocalThreadNotificationGate,
  encodeLocalThreadPath,
  resolveAndroidMonitorSyncDecision,
  resolveInlineReplyDisposition,
  shouldDeliverLocalAlertKind,
  type LocalThreadAlertKind,
  type LocalThreadNotificationObservation,
} from "./localThreadNotifications.logic";

function observation(
  overrides: Partial<LocalThreadNotificationObservation> = {},
): LocalThreadNotificationObservation {
  return {
    status: "ready",
    attention: null,
    requestId: null,
    settled: false,
    completedAt: null,
    backgroundWake: false,
    ...overrides,
  };
}

describe("localThreadNotifications.logic", () => {
  it("notifies once per approval request and avoids first-sighting spam", () => {
    const fired: Array<[string, LocalThreadAlertKind]> = [];
    const gate = createLocalThreadNotificationGate<string>((key, kind) => {
      fired.push([key, kind]);
    });

    const initialApproval = observation({
      status: "approval",
      attention: "approval:req-1",
      requestId: "req-1",
    });
    // First sighting of an already-pending approval on connect must not spam.
    gate.observe("t1", undefined, initialApproval, {
      archived: false,
      quiet: false,
      snoozed: false,
    });
    expect(fired).toEqual([]);

    // Repeated snapshot with same requestId stays silent.
    gate.observe("t1", initialApproval, initialApproval, {
      archived: false,
      quiet: false,
      snoozed: false,
    });
    expect(fired).toEqual([]);

    // A brand-new approval request fires immediately.
    const nextApproval = observation({
      status: "approval",
      attention: "approval:req-2",
      requestId: "req-2",
    });
    gate.observe("t1", initialApproval, nextApproval, {
      archived: false,
      quiet: false,
      snoozed: false,
    });
    expect(fired).toEqual([["t1", "approval"]]);
  });

  it("notifies completion once and suppresses snoozed or stopped runs", () => {
    const fired: Array<[string, LocalThreadAlertKind]> = [];
    const gate = createLocalThreadNotificationGate<string>((key, kind) => {
      fired.push([key, kind]);
    });

    const working = observation({ status: "working" });
    const done = observation({ status: "ready", settled: true, completedAt: 1000 });

    gate.observe("t1", undefined, working, { archived: false, quiet: false, snoozed: false });
    gate.observe("t1", working, done, { archived: false, quiet: false, snoozed: false });
    gate.observe("t1", done, done, { archived: false, quiet: false, snoozed: false });
    expect(fired).toEqual([["t1", "completion"]]);

    // Stopped (quiet) completion is skipped.
    const done2 = observation({ status: "ready", settled: true, completedAt: 2000 });
    gate.observe("t1", done, done2, { archived: false, quiet: true, snoozed: false });
    expect(fired).toEqual([["t1", "completion"]]);
  });

  it("respects onlyWhenNeeded filter", () => {
    expect(shouldDeliverLocalAlertKind("approval", true)).toBe(true);
    expect(shouldDeliverLocalAlertKind("input", true)).toBe(true);
    expect(shouldDeliverLocalAlertKind("failed", true)).toBe(true);
    expect(shouldDeliverLocalAlertKind("limited", true)).toBe(true);
    expect(shouldDeliverLocalAlertKind("completion", true)).toBe(false);
    expect(shouldDeliverLocalAlertKind("completion", false)).toBe(true);
  });

  it("builds prioritized Android local monitor payload with approval first", () => {
    const payload = buildAndroidLocalMonitorPayload(
      [
        {
          environmentId: "env-1",
          threadId: "t-work",
          title: "Refactor auth",
          projectName: "backend",
          status: "working",
          updatedAtMs: 200,
        },
        {
          environmentId: "env-1",
          threadId: "t-app",
          title: "Deploy prod",
          projectName: "infra",
          status: "approval",
          updatedAtMs: 100,
        },
      ],
      1,
    );

    expect(payload.active).toBe("true");
    expect(payload.activity_phase).toBe("waiting_for_approval");
    expect(payload.activity_path).toBe(encodeLocalThreadPath("env-1", "t-app"));
    expect(payload.activity_attention_count).toBe("1");
    expect(payload.activity_active_count).toBe("2");
    expect(payload.activity_line_0).toBe("Approval\tDeploy prod\tinfra");
    expect(payload.activity_line_1).toBe("Working\tRefactor auth\tbackend");
  });

  it("builds idle monitor payload when no threads are active", () => {
    const payload = buildAndroidLocalMonitorPayload([], 1);
    expect(payload.active).toBe("false");
    expect(payload.activity_line_0).toBeUndefined();
    expect(payload.activity_body).toContain("Listening");
  });

  it("defers Android monitor sync until OS permission, catalog, and preferences finish hydrating", () => {
    expect(
      resolveAndroidMonitorSyncDecision({
        osPermissionGranted: null,
        catalogReady: true,
        prefsLoaded: true,
        localEnabled: true,
        backgroundMonitorEnabled: true,
        uncoveredEnvironmentCount: 1,
      }),
    ).toBe("defer");

    expect(
      resolveAndroidMonitorSyncDecision({
        osPermissionGranted: true,
        catalogReady: false,
        prefsLoaded: true,
        localEnabled: true,
        backgroundMonitorEnabled: true,
        uncoveredEnvironmentCount: 0,
      }),
    ).toBe("defer");

    expect(
      resolveAndroidMonitorSyncDecision({
        osPermissionGranted: true,
        catalogReady: true,
        prefsLoaded: false,
        localEnabled: true,
        backgroundMonitorEnabled: true,
        uncoveredEnvironmentCount: 1,
      }),
    ).toBe("defer");

    expect(
      resolveAndroidMonitorSyncDecision({
        osPermissionGranted: true,
        catalogReady: true,
        prefsLoaded: true,
        pendingUserPause: true,
        localEnabled: true,
        backgroundMonitorEnabled: true,
        uncoveredEnvironmentCount: 1,
      }),
    ).toBe("defer");

    expect(
      resolveAndroidMonitorSyncDecision({
        osPermissionGranted: true,
        catalogReady: true,
        prefsLoaded: true,
        localEnabled: true,
        backgroundMonitorEnabled: true,
        uncoveredEnvironmentCount: 1,
      }),
    ).toBe("run");

    expect(
      resolveAndroidMonitorSyncDecision({
        osPermissionGranted: false,
        catalogReady: true,
        prefsLoaded: true,
        localEnabled: true,
        backgroundMonitorEnabled: true,
        uncoveredEnvironmentCount: 1,
      }),
    ).toBe("stop");
  });

  it("enqueues inline replies once the catalog confirms the environment and drops invalid targets", () => {
    expect(
      resolveInlineReplyDisposition({
        scopeDenied: false,
        catalogReady: false,
        environmentExists: false,
        hasThread: false,
        shellLiveWithSnapshot: false,
      }),
    ).toBe("wait");

    // Offline / headless wake: enqueue durably without waiting for a live shell or session response.
    expect(
      resolveInlineReplyDisposition({
        scopeDenied: false,
        catalogReady: true,
        environmentExists: true,
        hasThread: false,
        shellLiveWithSnapshot: false,
      }),
    ).toBe("send");

    expect(
      resolveInlineReplyDisposition({
        scopeDenied: false,
        catalogReady: true,
        environmentExists: true,
        hasThread: true,
        shellLiveWithSnapshot: false,
      }),
    ).toBe("send");

    expect(
      resolveInlineReplyDisposition({
        scopeDenied: true,
        catalogReady: true,
        environmentExists: true,
        hasThread: true,
        shellLiveWithSnapshot: true,
      }),
    ).toBe("drop");

    expect(
      resolveInlineReplyDisposition({
        scopeDenied: false,
        catalogReady: true,
        environmentExists: false,
        hasThread: false,
        shellLiveWithSnapshot: false,
      }),
    ).toBe("drop");

    expect(
      resolveInlineReplyDisposition({
        scopeDenied: false,
        catalogReady: true,
        environmentExists: true,
        hasThread: false,
        shellLiveWithSnapshot: true,
      }),
    ).toBe("drop");
  });
});
