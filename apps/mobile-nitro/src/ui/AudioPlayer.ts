import { AudioPlayer, type AudioPlayerStatus } from "app-harpiauikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
