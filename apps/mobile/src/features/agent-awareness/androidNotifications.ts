import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
  postLocalAlert?(
    scheme: string,
    alertKey: StringOrText,
    title: string,
    body: string,
    path: string | null,
    actionLabel: string | null,
    bypassOnScreenCheck: boolean,
  ): boolean;
  cancelLocalAlert?(alertKey: string): void;
  cancelAllLocalAlerts?(): void;
  updateLocalMonitor?(scheme: string, enabled: boolean, data: Record<string, string>): boolean;
  isLocalMonitorRunning?(): boolean;
  addListener?(eventName: "onMonitorPaused", listener: () => void): { remove(): void };
  addListener?(
    eventName: "onMonitorRunningChanged",
    listener: (event: { readonly running: boolean }) => void,
  ): { remove(): void };
}

type StringOrText = string;

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("HarpiaAgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

export function supportsAndroidLocalNotifications(): boolean {
  return typeof native?.postLocalAlert === "function";
}

export function supportsAndroidBackgroundMonitor(): boolean {
  return typeof native?.updateLocalMonitor === "function";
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

export function postAndroidLocalAlert(input: {
  readonly alertKey: string;
  readonly title: string;
  readonly body: string;
  readonly path: string | null;
  readonly actionLabel?: string | null;
  readonly bypassOnScreenCheck?: boolean;
}): boolean {
  if (!native?.postLocalAlert) return false;
  return native.postLocalAlert(
    appScheme(),
    input.alertKey,
    input.title,
    input.body,
    input.path,
    input.actionLabel ?? null,
    input.bypassOnScreenCheck === true,
  );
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

export function subscribeAndroidMonitorPaused(listener: () => void): () => void {
  const subscription = native?.addListener?.("onMonitorPaused", listener);
  return () => subscription?.remove();
}

export function subscribeAndroidMonitorRunningChanged(
  listener: (running: boolean) => void,
): () => void {
  const subscription = native?.addListener?.("onMonitorRunningChanged", (event) => {
    listener(event.running);
  });
  return () => subscription?.remove();
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return Platform.OS === "android" && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings?.()) {
    await Linking.openSettings();
  }
}
