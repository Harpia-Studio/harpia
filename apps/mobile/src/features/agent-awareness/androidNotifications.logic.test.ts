import { describe, expect, it, vi } from "vite-plus/test";

import {
  acknowledgePendingAndroidNotificationReplyOn,
  consumePendingAndroidMonitorPausedOn,
  hasPendingAndroidMonitorPausedOn,
  peekPendingAndroidNotificationRepliesOn,
  postAndroidLocalAlertOn,
  supportsAndroidLocalNotificationsOn,
} from "./androidNotifications.logic";

describe("androidNotifications.logic", () => {
  it("uses postLocalAlertPayload when available on newer native builds", () => {
    const postLocalAlertPayload = vi.fn(() => true);
    const postLocalAlert = vi.fn(() => false);
    const native = { postLocalAlertPayload, postLocalAlert };

    expect(supportsAndroidLocalNotificationsOn(native)).toBe(true);
    expect(
      postAndroidLocalAlertOn(native, "harpia-dev", {
        alertKey: "env:thread",
        title: "Finished",
        body: "Done",
        path: "/threads/env/thread",
        actionLabel: "Open",
        soundKind: "completion",
        soundId: "harpia",
        vibrationEnabled: true,
        replyEnvironmentId: "env",
        replyThreadId: "thread",
        replyLabel: "Reply",
        replyHint: "Send a follow-up…",
      }),
    ).toBe(true);

    expect(postLocalAlertPayload).toHaveBeenCalledWith("harpia-dev", {
      alertKey: "env:thread",
      title: "Finished",
      body: "Done",
      path: "/threads/env/thread",
      actionLabel: "Open",
      bypassOnScreenCheck: false,
      soundKind: "completion",
      soundId: "harpia",
      vibrationEnabled: true,
      replyEnvironmentId: "env",
      replyThreadId: "thread",
      replyLabel: "Reply",
      replyHint: "Send a follow-up…",
    });
    expect(postLocalAlert).not.toHaveBeenCalled();
  });

  it("falls back to legacy 7-arg postLocalAlert on older dev-client binaries", () => {
    const postLocalAlert = vi.fn(() => true);
    const native = { postLocalAlert };

    expect(supportsAndroidLocalNotificationsOn(native)).toBe(true);
    expect(
      postAndroidLocalAlertOn(native, "harpia-dev", {
        alertKey: "test",
        title: "Test",
        body: "Body",
        path: "/",
        actionLabel: "Open",
        bypassOnScreenCheck: true,
        soundKind: "input",
        soundId: "harpia",
        vibrationEnabled: true,
      }),
    ).toBe(true);

    expect(postLocalAlert).toHaveBeenCalledWith(
      "harpia-dev",
      "test",
      "Test",
      "Body",
      "/",
      "Open",
      true,
    );
  });

  it("peeks and consumes pending Android monitor pauses safely across native versions", () => {
    const hasPendingMonitorPaused = vi.fn(() => true);
    const consumePendingMonitorPaused = vi.fn(() => true);
    expect(
      hasPendingAndroidMonitorPausedOn({ hasPendingMonitorPaused, consumePendingMonitorPaused }),
    ).toBe(true);
    expect(hasPendingMonitorPaused).toHaveBeenCalledTimes(1);
    expect(consumePendingMonitorPaused).not.toHaveBeenCalled();

    expect(hasPendingAndroidMonitorPausedOn({ consumePendingMonitorPaused })).toBe(true);
    expect(consumePendingMonitorPaused).toHaveBeenCalledTimes(1);

    expect(consumePendingAndroidMonitorPausedOn({ consumePendingMonitorPaused })).toBe(true);
    expect(consumePendingMonitorPaused).toHaveBeenCalledTimes(2);

    expect(hasPendingAndroidMonitorPausedOn({})).toBe(false);
    expect(hasPendingAndroidMonitorPausedOn(null)).toBe(false);
    expect(consumePendingAndroidMonitorPausedOn({})).toBe(false);
    expect(consumePendingAndroidMonitorPausedOn(null)).toBe(false);
  });

  it("peeks and acknowledges pending inline replies when supported and falls back to consume", () => {
    const reply = {
      replyId: "reply-1",
      environmentId: "env",
      threadId: "thread",
      text: "Ship it",
      alertKey: "env:thread",
    };
    const peekPendingNotificationReplies = vi.fn(() => [reply]);
    const acknowledgePendingNotificationReply = vi.fn(() => true);
    const consumePendingNotificationReplies = vi.fn(() => [reply]);

    expect(
      peekPendingAndroidNotificationRepliesOn({
        peekPendingNotificationReplies,
        acknowledgePendingNotificationReply,
        consumePendingNotificationReplies,
      }),
    ).toEqual([reply]);
    expect(peekPendingNotificationReplies).toHaveBeenCalledTimes(1);
    expect(consumePendingNotificationReplies).not.toHaveBeenCalled();

    expect(
      acknowledgePendingAndroidNotificationReplyOn(
        { acknowledgePendingNotificationReply },
        "reply-1",
      ),
    ).toBe(true);
    expect(acknowledgePendingNotificationReply).toHaveBeenCalledWith("reply-1");

    expect(peekPendingAndroidNotificationRepliesOn({ consumePendingNotificationReplies })).toEqual([
      reply,
    ]);
    expect(consumePendingNotificationReplies).toHaveBeenCalledTimes(1);
    expect(peekPendingAndroidNotificationRepliesOn(null)).toEqual([]);
    expect(acknowledgePendingAndroidNotificationReplyOn(null, "reply-1")).toBe(false);
  });
});
