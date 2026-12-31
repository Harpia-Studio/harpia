import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

import type { NotificationSoundId } from "../../persistence/mobile-preferences";
import {
  acknowledgePendingAndroidNotificationReplyOn,
  consumePendingAndroidMonitorPausedOn,
  hasPendingAndroidMonitorPausedOn,
  peekPendingAndroidNotificationRepliesOn,
  postAndroidLocalAlertOn,
  supportsAndroidLocalNotificationsOn,
  type AndroidLocalAlertInput,
  type AndroidLocalAlertNative,
  type AndroidNotificationReplyEvent,
} from "./androidNotifications.logic";

export type { AndroidNotificationReplyEvent };

interface AndroidAgentNotifications extends AndroidLocalAlertNative {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  configureAlertAudio?(soundId: string, vibrationEnabled: boolean): void;
  playSoundPreview?(soundId: string, soundKind: string): boolean;
  stopSoundPreview?(): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  isIgnoringBatteryOptimizations?(): boolean;
  openBatteryOptimizationSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
  cancelLocalAlert?(alertKey: string): void;
  cancelAllLocalAlerts?(): void;
  updateLocalMonitor?(scheme: string, enabled: boolean, data: Record<string, string>): boolean;
  isLocalMonitorRunning?(): boolean;
  addListener?(eventName: "onMonitorPaused", listener: () => void): { remove(): void };
  addListener?(
    eventName: "onMonitorRunningChanged",
    listener: (event: { readonly running: boolean }) => void,
  ): { remove(): void };
  addListener?(
    eventName: "onNotificationReply",
    listener: (event: AndroidNotificationReplyEvent) => void,
  ): { remove(): void };
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("HarpiaAgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

export function supportsAndroidLocalNotifications(): boolean {
  return supportsAndroidLocalNotificationsOn(native);
}

export function supportsAndroidBackgroundMonitor(): boolean {
  return typeof native?.updateLocalMonitor === "function";
}

export function supportsAndroidBatteryOptimizationSettings(): boolean {
  return (
    Platform.OS === "android" &&
    typeof native?.isIgnoringBatteryOptimizations === "function" &&
    typeof native?.openBatteryOptimizationSettings === "function"
  );
}

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "harpia";
}

export function configureAndroidAgentNotifications(
  deviceId: string,
  userId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure?.(deviceId, userId, appScheme(), ongoingEnabled);
}

export function configureAndroidAlertAudio(
  soundId: NotificationSoundId,
  vibrationEnabled: boolean,
): void {
  native?.configureAlertAudio?.(soundId, vibrationEnabled);
}

export function playAndroidSoundPreview(
  soundId: NotificationSoundId,
  soundKind: "input" | "completion",
): boolean {
  return native?.playSoundPreview?.(soundId, soundKind) ?? false;
}

export function stopAndroidSoundPreview(): void {
  native?.stopSoundPreview?.();
}

export function showAndroidShowcaseAgentActivity(data: Record<string, string>): boolean {
  if (!native?.showShowcaseActivity) return false;
  native.showShowcaseActivity(appScheme(), data);
  return true;
}

export function clearAndroidAgentNotifications(): void {
  native?.clear?.();
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen?.(path);
}

export function postAndroidLocalAlert(input: AndroidLocalAlertInput): boolean {
  return postAndroidLocalAlertOn(native, appScheme(), input);
}

export function cancelAndroidLocalAlert(alertKey: string): void {
  native?.cancelLocalAlert?.(alertKey);
}

export function cancelAllAndroidLocalAlerts(): void {
  native?.cancelAllLocalAlerts?.();
}

export function updateAndroidLocalMonitor(enabled: boolean, data: Record<string, string>): boolean {
  if (!native?.updateLocalMonitor) return false;
  return native.updateLocalMonitor(appScheme(), enabled, data);
}

export function isAndroidLocalMonitorRunning(): boolean {
  return native?.isLocalMonitorRunning?.() ?? false;
}

export function isAndroidIgnoringBatteryOptimizations(): boolean {
  if (Platform.OS !== "android") return true;
  return native?.isIgnoringBatteryOptimizations?.() ?? true;
}

export function openAndroidBatteryOptimizationSettings(): boolean {
  return native?.openBatteryOptimizationSettings?.() ?? false;
}

export function subscribeAndroidMonitorPaused(listener: () => void): () => void {
  const subscription = native?.addListener?.("onMonitorPaused", listener);
  return () => subscription?.remove();
}

export function subscribeAndroidMonitorRunningChanged(
  listener: (running: boolean) => void,
): () => void {
  const subscription = native?.addListener?.("onMonitorRunningChanged", (event) => {
    listener(event.running === true);
  });
  return () => subscription?.remove();
}

export function subscribeAndroidNotificationReply(
  listener: (event: AndroidNotificationReplyEvent) => void,
): () => void {
  const subscription = native?.addListener?.("onNotificationReply", listener);
  return () => subscription?.remove();
}

export function peekPendingAndroidNotificationReplies(): ReadonlyArray<AndroidNotificationReplyEvent> {
  return peekPendingAndroidNotificationRepliesOn(native);
}

export function acknowledgePendingAndroidNotificationReply(replyId: string): boolean {
  return acknowledgePendingAndroidNotificationReplyOn(native, replyId);
}

export function consumePendingAndroidNotificationReplies(): ReadonlyArray<AndroidNotificationReplyEvent> {
  return native?.consumePendingNotificationReplies?.() ?? [];
}

export function hasPendingAndroidMonitorPaused(): boolean {
  return hasPendingAndroidMonitorPausedOn(native);
}

export function consumePendingAndroidMonitorPaused(): boolean {
  return consumePendingAndroidMonitorPausedOn(native);
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return (
    Platform.OS === "android" &&
    typeof Platform.Version === "number" &&
    Platform.Version >= 36 &&
    typeof native?.openLiveUpdateSettings === "function"
  );
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (native?.openLiveUpdateSettings?.()) return;
  await Linking.openSettings();
}
