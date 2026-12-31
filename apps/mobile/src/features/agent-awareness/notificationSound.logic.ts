import type { NotificationSoundId } from "../../persistence/mobile-preferences";
import type { LocalThreadAlertKind } from "./localThreadNotifications.logic";

export const DEFAULT_NOTIFICATION_SOUND: NotificationSoundId = "harpia";

export function resolveAlertSoundKind(kind: LocalThreadAlertKind): "input" | "completion" {
  return kind === "completion" ? "completion" : "input";
}

export function canPreviewNotificationSound(
  soundId: NotificationSoundId,
  platformOS: string,
): boolean {
  return soundId !== "silent" && (platformOS === "android" || soundId !== "system");
}

/** Resolves the `content.sound` argument for iOS `expo-notifications`. */
export function resolveIosNotificationSound(
  soundId: NotificationSoundId,
  soundKind: "input" | "completion",
): string | boolean {
  switch (soundId) {
    case "harpia":
      return soundKind === "completion"
        ? "harpia_notification_completion.wav"
        : "harpia_notification_input.wav";
    case "harpia-input":
      return "harpia_notification_input.wav";
    case "harpia-completion":
      return "harpia_notification_completion.wav";
    case "system":
      return true;
    case "silent":
      return false;
  }
}
