import type { NotificationSoundId } from "../../persistence/mobile-preferences";

export interface AndroidNotificationReplyEvent {
  readonly replyId?: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly text: string;
  readonly alertKey: string;
}

export interface AndroidLocalAlertNative {
  postLocalAlert?(
    scheme: string,
    alertKey: string,
    title: string,
    body: string,
    path: string | null,
    actionLabel: string | null,
    bypassOnScreenCheck: boolean,
  ): boolean;
  postLocalAlertPayload?(scheme: string, payload: Record<string, unknown>): boolean;
  hasPendingMonitorPaused?(): boolean;
  consumePendingMonitorPaused?(): boolean;
  peekPendingNotificationReplies?(): ReadonlyArray<AndroidNotificationReplyEvent>;
  acknowledgePendingNotificationReply?(replyId: string): boolean;
  consumePendingNotificationReplies?(): ReadonlyArray<AndroidNotificationReplyEvent>;
}

export interface AndroidLocalAlertInput {
  readonly alertKey: string;
  readonly title: string;
  readonly body: string;
  readonly path: string | null;
  readonly actionLabel?: string | null;
  readonly bypassOnScreenCheck?: boolean;
  readonly soundKind?: "input" | "completion";
  readonly soundId?: NotificationSoundId;
  readonly vibrationEnabled?: boolean;
  readonly replyEnvironmentId?: string | null;
  readonly replyThreadId?: string | null;
  readonly replyLabel?: string | null;
  readonly replyHint?: string | null;
}

export function supportsAndroidLocalNotificationsOn(
  native: Pick<AndroidLocalAlertNative, "postLocalAlert" | "postLocalAlertPayload"> | null,
): boolean {
  return (
    typeof native?.postLocalAlertPayload === "function" ||
    typeof native?.postLocalAlert === "function"
  );
}

export function postAndroidLocalAlertOn(
  native: Pick<AndroidLocalAlertNative, "postLocalAlert" | "postLocalAlertPayload"> | null,
  scheme: string,
  input: AndroidLocalAlertInput,
): boolean {
  if (typeof native?.postLocalAlertPayload === "function") {
    return native.postLocalAlertPayload(scheme, {
      alertKey: input.alertKey,
      title: input.title,
      body: input.body,
      path: input.path,
      actionLabel: input.actionLabel ?? null,
      bypassOnScreenCheck: input.bypassOnScreenCheck === true,
      soundKind: input.soundKind ?? "input",
      soundId: input.soundId ?? null,
      vibrationEnabled: input.vibrationEnabled ?? null,
      replyEnvironmentId: input.replyEnvironmentId ?? null,
      replyThreadId: input.replyThreadId ?? null,
      replyLabel: input.replyLabel ?? null,
      replyHint: input.replyHint ?? null,
    });
  }
  if (typeof native?.postLocalAlert === "function") {
    return native.postLocalAlert(
      scheme,
      input.alertKey,
      input.title,
      input.body,
      input.path,
      input.actionLabel ?? null,
      input.bypassOnScreenCheck === true,
    );
  }
  return false;
}

export function hasPendingAndroidMonitorPausedOn(
  native: Pick<
    AndroidLocalAlertNative,
    "hasPendingMonitorPaused" | "consumePendingMonitorPaused"
  > | null,
): boolean {
  if (typeof native?.hasPendingMonitorPaused === "function") {
    return native.hasPendingMonitorPaused();
  }
  return native?.consumePendingMonitorPaused?.() ?? false;
}

export function consumePendingAndroidMonitorPausedOn(
  native: Pick<AndroidLocalAlertNative, "consumePendingMonitorPaused"> | null,
): boolean {
  return native?.consumePendingMonitorPaused?.() ?? false;
}

export function peekPendingAndroidNotificationRepliesOn(
  native: Pick<
    AndroidLocalAlertNative,
    | "peekPendingNotificationReplies"
    | "acknowledgePendingNotificationReply"
    | "consumePendingNotificationReplies"
  > | null,
): ReadonlyArray<AndroidNotificationReplyEvent> {
  if (
    typeof native?.peekPendingNotificationReplies === "function" &&
    typeof native?.acknowledgePendingNotificationReply === "function"
  ) {
    return native.peekPendingNotificationReplies();
  }
  return native?.consumePendingNotificationReplies?.() ?? [];
}

export function acknowledgePendingAndroidNotificationReplyOn(
  native: Pick<AndroidLocalAlertNative, "acknowledgePendingNotificationReply"> | null,
  replyId: string,
): boolean {
  return native?.acknowledgePendingNotificationReply?.(replyId) ?? false;
}
