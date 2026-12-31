import { describe, expect, it } from "vite-plus/test";

import {
  canPreviewNotificationSound,
  resolveAlertSoundKind,
  resolveIosNotificationSound,
} from "./notificationSound.logic";

describe("notificationSound.logic", () => {
  it("maps alert kinds to desktop input vs completion chimes", () => {
    expect(resolveAlertSoundKind("approval")).toBe("input");
    expect(resolveAlertSoundKind("input")).toBe("input");
    expect(resolveAlertSoundKind("request")).toBe("input");
    expect(resolveAlertSoundKind("failed")).toBe("input");
    expect(resolveAlertSoundKind("limited")).toBe("input");
    expect(resolveAlertSoundKind("completion")).toBe("completion");
  });

  it("resolves iOS bundled sounds matching desktop presets, system, and silent", () => {
    expect(resolveIosNotificationSound("harpia", "input")).toBe("harpia_notification_input.wav");
    expect(resolveIosNotificationSound("harpia", "completion")).toBe(
      "harpia_notification_completion.wav",
    );
    expect(resolveIosNotificationSound("harpia-input", "completion")).toBe(
      "harpia_notification_input.wav",
    );
    expect(resolveIosNotificationSound("harpia-completion", "input")).toBe(
      "harpia_notification_completion.wav",
    );
    expect(resolveIosNotificationSound("system", "input")).toBe(true);
    expect(resolveIosNotificationSound("silent", "input")).toBe(false);
  });

  it("hides preview playback for silent everywhere and for system sound on iOS", () => {
    expect(canPreviewNotificationSound("harpia", "ios")).toBe(true);
    expect(canPreviewNotificationSound("harpia-input", "ios")).toBe(true);
    expect(canPreviewNotificationSound("harpia-completion", "ios")).toBe(true);
    expect(canPreviewNotificationSound("system", "ios")).toBe(false);
    expect(canPreviewNotificationSound("silent", "ios")).toBe(false);
    expect(canPreviewNotificationSound("system", "android")).toBe(true);
    expect(canPreviewNotificationSound("silent", "android")).toBe(false);
  });
});
