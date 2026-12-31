import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import { msg, type Msg } from "gt-react-native";
import { Platform } from "react-native";

import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";
import type { NotificationSoundId } from "../../persistence/mobile-preferences";
import { playAndroidSoundPreview, stopAndroidSoundPreview } from "./androidNotifications";
import {
  canPreviewNotificationSound,
  DEFAULT_NOTIFICATION_SOUND,
  resolveAlertSoundKind,
  resolveIosNotificationSound,
} from "./notificationSound.logic";

export {
  canPreviewNotificationSound,
  DEFAULT_NOTIFICATION_SOUND,
  resolveAlertSoundKind,
  resolveIosNotificationSound,
};

export interface NotificationSoundOption {
  readonly id: NotificationSoundId;
  readonly label: string | Msg;
  readonly detail: string | Msg;
  readonly previewKind: "input" | "completion";
}

export const NOTIFICATION_SOUND_OPTIONS: ReadonlyArray<NotificationSoundOption> = [
  {
    id: "harpia",
    label: msg({ context: "notification sound option" })`Harpia (Desktop)`,
    detail: msg`Same chimes as desktop: distinct tone for attention vs. finished.`,
    previewKind: "input",
  },
  {
    id: "harpia-input",
    label: msg({ context: "notification sound option" })`Harpia attention`,
    detail: msg`Desktop attention chime for every alert.`,
    previewKind: "input",
  },
  {
    id: "harpia-completion",
    label: msg({ context: "notification sound option" })`Harpia complete`,
    detail: msg`Soft desktop completion chime for every alert.`,
    previewKind: "completion",
  },
  {
    id: "system",
    label: msg({ context: "notification sound option" })`System default`,
    detail: msg`Uses your device's default notification sound.`,
    previewKind: "input",
  },
  {
    id: "silent",
    label: msg({ context: "notification sound option" })`Silent`,
    detail: msg`Visual alerts without playing a sound.`,
    previewKind: "input",
  },
];

interface ActiveJsPreview {
  readonly player: AudioPlayer;
  readonly playback: ReturnType<typeof createAudioPlaybackSession>;
  readonly statusSub: { remove(): void } | null;
}

let activeJsPreview: ActiveJsPreview | null = null;
let activeJsPreviewTimer: ReturnType<typeof setTimeout> | null = null;

function releaseJsPreviewPlayer(): void {
  if (activeJsPreviewTimer !== null) {
    clearTimeout(activeJsPreviewTimer);
    activeJsPreviewTimer = null;
  }
  const current = activeJsPreview;
  if (current === null) return;
  activeJsPreview = null;
  current.statusSub?.remove();
  try {
    current.playback.stop();
  } catch {
    // Ignore already stopped playback session.
  }
  disposeAudioPlayer(current.player);
}

export function stopNotificationSoundPreview(): void {
  if (Platform.OS === "android") {
    stopAndroidSoundPreview();
  }
  releaseJsPreviewPlayer();
}

export function playNotificationSoundPreview(
  soundId: NotificationSoundId,
  soundKind: "input" | "completion" = "input",
): void {
  stopNotificationSoundPreview();
  if (soundId === "silent") return;

  if (Platform.OS === "android") {
    playAndroidSoundPreview(soundId, soundKind);
    return;
  }

  if (soundId === "system") return;
  const playCompletion =
    soundId === "harpia-completion" || (soundId === "harpia" && soundKind === "completion");
  const asset = playCompletion
    ? (require("../../../assets/sounds/harpia_notification_completion.wav") as number)
    : (require("../../../assets/sounds/harpia_notification_input.wav") as number);
  let player: AudioPlayer | null = null;
  try {
    player = createAudioPlayer(asset);
    const createdPlayer = player;
    const playback = createAudioPlaybackSession(createdPlayer, false, (requested, reason) => {
      if (!requested && reason === "focus-loss" && activeJsPreview?.player === createdPlayer) {
        releaseJsPreviewPlayer();
      }
    });
    const statusSub =
      typeof createdPlayer.addListener === "function"
        ? createdPlayer.addListener("playbackStatusUpdate", (status) => {
            if (status.didJustFinish && activeJsPreview?.player === createdPlayer) {
              releaseJsPreviewPlayer();
            }
          })
        : null;
    const entry: ActiveJsPreview = { player: createdPlayer, playback, statusSub };
    activeJsPreview = entry;
    activeJsPreviewTimer = setTimeout(() => {
      if (activeJsPreview === entry) {
        releaseJsPreviewPlayer();
      }
    }, 3_000);
    void playback
      .play()
      .then((accepted) => {
        if (!accepted && activeJsPreview === entry) {
          releaseJsPreviewPlayer();
        }
      })
      .catch(() => {
        if (activeJsPreview === entry) {
          releaseJsPreviewPlayer();
        }
      });
  } catch {
    if (activeJsPreview !== null) {
      releaseJsPreviewPlayer();
    } else if (player !== null) {
      disposeAudioPlayer(player);
    }
  }
}
