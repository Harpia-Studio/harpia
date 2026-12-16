import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OrchestrationV2VaultSsoChallenge,
  ThreadId,
  VaultSsoChallenge,
  VaultSsoChallengeStatus,
} from "@harpia/contracts";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { cn } from "../../lib/cn";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useAtomCommand } from "../../state/use-atom-command";
import { vaultEnvironment } from "../../state/vault";

const KEY_SYMBOL: AppSymbolName = { ios: "key", android: "lock" };
const APPROVE_SYMBOL: AppSymbolName = { ios: "checkmark.shield", android: "lock" };

const ACTIVE_STATUSES = new Set<VaultSsoChallengeStatus>([
  "pending",
  "authenticating",
  "captcha_fallback",
]);

export function isActiveVaultSsoChallengeStatus(status: VaultSsoChallengeStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

function formatRemainingCountdown(expiresAt: string, nowMs: number): string | null {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return null;
  const remainingSec = Math.max(0, Math.ceil((expiresMs - nowMs) / 1000));
  if (remainingSec <= 0) return null;
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function statusPillClasses(status: VaultSsoChallengeStatus): {
  readonly container: string;
  readonly text: string;
} {
  switch (status) {
    case "pending":
    case "captcha_fallback":
      return {
        container: "bg-warning/15 border-warning/30",
        text: "text-warning-foreground",
      };
    case "authenticating":
      return {
        container: "bg-primary/15 border-primary/30",
        text: "text-primary-text",
      };
    case "approved":
      return {
        container: "bg-adaptive-emerald-600-400/15 border-adaptive-emerald-600-400/30",
        text: "text-adaptive-emerald-600-400",
      };
    case "failed":
      return {
        container: "bg-danger border-danger-border",
        text: "text-danger-foreground",
      };
    case "cancelled":
    case "expired":
      return {
        container: "bg-subtle border-border",
        text: "text-foreground-muted",
      };
  }
}

export function VaultSsoChallengeCard(props: {
  readonly environmentId: EnvironmentId;
  readonly challenge: VaultSsoChallenge;
  readonly compact?: boolean;
}) {
  const { environmentId, challenge, compact = false } = props;
  const gt = useGT();
  const canRespond = useAtomValue(
    vaultEnvironment.respondSsoChallenge.permissionAtom(environmentId),
  );
  const respondSsoChallenge = useAtomCommand(vaultEnvironment.respondSsoChallenge, {
    label: "respond to vault SSO challenge",
    reportFailure: false,
  });

  const active = isActiveVaultSsoChallengeStatus(challenge.status);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [busyAction, setBusyAction] = useState<
    "approve_auto_login" | "open_browser" | "cancel" | null
  >(null);

  const expiresAtMs = Date.parse(challenge.expiresAt);
  const remaining = active ? formatRemainingCountdown(challenge.expiresAt, nowMs) : null;
  const shouldTick = active && Number.isFinite(expiresAtMs) && remaining !== null;

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- 1s text countdown tick while SSO challenge is active and unexpired
  useEffect(() => {
    if (!shouldTick) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresAtMs) {
        clearInterval(timer);
      }
    }, 1_000);
    return () => clearInterval(timer);
  }, [shouldTick, expiresAtMs]);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- resets temporary copied indicator after 2s
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const hasAutoLoginMaterial = challenge.hasAutoLoginCredentials || challenge.hasPasskey;
  const autoLoginBlockedReason = !canRespond
    ? gt`You do not have permission to approve SSO challenges in this environment.`
    : !challenge.originAllowed
      ? gt`The verification URL origin is not allowed by this profile's SSO allowlist.`
      : !hasAutoLoginMaterial
        ? gt`Add a web credential or passkey for this profile in Vault Settings to enable auto-login.`
        : null;

  const autoLoginDisabled =
    busyAction !== null ||
    challenge.status === "authenticating" ||
    challenge.status === "captcha_fallback" ||
    autoLoginBlockedReason !== null;

  const showCaptchaBanner = challenge.captchaDetected || challenge.status === "captcha_fallback";

  const statusLabel = (() => {
    switch (challenge.status) {
      case "pending":
        return gt`Pending`;
      case "authenticating":
        return gt`Authenticating`;
      case "captcha_fallback":
        return gt`Manual required`;
      case "approved":
        return gt`Approved`;
      case "cancelled":
        return gt`Cancelled`;
      case "expired":
        return gt`Expired`;
      case "failed":
        return gt`Failed`;
    }
  })();

  const statusStyle = statusPillClasses(challenge.status);

  const handleCopyCode = async () => {
    if (!challenge.userCode) return;
    const ok = await tryCopyTextWithHaptic(challenge.userCode, {
      target: "SSO device code",
      feedback: "selection",
    });
    if (ok) setCopied(true);
  };

  const handleApproveAutoLogin = async () => {
    if (autoLoginDisabled) return;
    setBusyAction("approve_auto_login");
    await respondSsoChallenge({
      environmentId,
      input: { challengeId: challenge.id, action: "approve_auto_login" },
    });
    setBusyAction(null);
  };

  const handleOpenInBrowser = async () => {
    const url = challenge.verificationUrl;
    if (!url || busyAction !== null) return;
    setBusyAction("open_browser");
    void tryOpenExternalUrl(url, "provider-auth");
    if (canRespond) {
      await respondSsoChallenge({
        environmentId,
        input: { challengeId: challenge.id, action: "mark_manual_opened" },
      });
    }
    setBusyAction(null);
  };

  const handleCancel = async () => {
    if (!canRespond || busyAction !== null) return;
    setBusyAction("cancel");
    await respondSsoChallenge({
      environmentId,
      input: { challengeId: challenge.id, action: "cancel" },
    });
    setBusyAction(null);
  };

  return (
    <View
      className={cn(
        "gap-3 rounded-[20px] border border-border bg-card-alt",
        compact ? "p-3.5" : "mb-3 p-4",
      )}
    >
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
          <View className="h-7 w-7 items-center justify-center rounded-lg border border-border bg-card">
            <SymbolView name={KEY_SYMBOL} size={14} tintColorClassName="accent-foreground" />
          </View>
          <Text className="shrink font-t3-bold text-sm text-foreground" numberOfLines={1}>
            {challenge.profileName}
          </Text>
          <View className="rounded-full border border-border bg-subtle px-2 py-0.5">
            <Text className="font-mono text-2xs text-foreground-muted">{challenge.provider}</Text>
          </View>
          <View className={cn("rounded-full border px-2 py-0.5", statusStyle.container)}>
            <Text className={cn("font-t3-medium text-2xs", statusStyle.text)}>{statusLabel}</Text>
          </View>
        </View>
        {active ? (
          <View className="flex-row items-center gap-1">
            <SymbolView name="clock" size={12} tintColorClassName="accent-icon-muted" />
            <Text className="font-t3-medium text-xs tabular-nums text-foreground-muted">
              {remaining ? gt`Expires in ${{ remaining }}` : gt`Expired`}
            </Text>
          </View>
        ) : null}
      </View>

      {challenge.verificationUrl || challenge.userCode ? (
        <View className="gap-2 rounded-xl border border-border bg-card px-3 py-2.5">
          {challenge.verificationUrl ? (
            <Pressable
              accessibilityRole="link"
              accessibilityLabel={gt`Open verification URL`}
              onPress={() => void handleOpenInBrowser()}
              className="flex-row items-center gap-2 active:opacity-70"
            >
              <Text className="text-xs text-foreground-muted">
                <T>URL</T>
              </Text>
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                className="min-w-0 flex-1 font-mono text-xs text-primary-text underline"
              >
                {challenge.verificationUrl}
              </Text>
            </Pressable>
          ) : null}
          {challenge.userCode ? (
            <View className="flex-row items-center justify-between gap-2">
              <View className="min-w-0 flex-1 flex-row items-center gap-2">
                <Text className="text-xs text-foreground-muted">
                  <T>Code</T>
                </Text>
                <View className="rounded-md bg-subtle px-2 py-0.5">
                  <Text
                    selectable
                    className="font-mono text-sm font-semibold tracking-wider text-foreground"
                  >
                    {challenge.userCode}
                  </Text>
                </View>
              </View>
              <Button
                label={
                  copied
                    ? gt`Copied`
                    : gt({ context: "verb, copies device code to clipboard" })`Copy`
                }
                icon={copied ? "checkmark" : "doc.on.doc"}
                tone="secondary"
                size="compact"
                onPress={() => void handleCopyCode()}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {showCaptchaBanner ? (
        <Notice
          icon="exclamationmark.triangle"
          message={gt`CAPTCHA detected. Automation aborted safely. Tap Open in Browser to finish signing in manually.`}
        />
      ) : null}

      {challenge.errorMessage ? (
        <Notice tone="danger" icon="exclamationmark.circle" message={challenge.errorMessage} />
      ) : null}

      {active ? (
        <View className="gap-2">
          <Button
            label={gt`Approve Auto-Login`}
            icon={APPROVE_SYMBOL}
            tone="primary"
            size="compact"
            fullWidth
            loading={busyAction === "approve_auto_login" || challenge.status === "authenticating"}
            disabled={autoLoginDisabled}
            onPress={() => void handleApproveAutoLogin()}
          />
          <View className="flex-row items-center gap-2">
            {challenge.verificationUrl ? (
              <View className="flex-1">
                <Button
                  label={gt`Open in Browser`}
                  icon="safari"
                  tone="secondary"
                  size="compact"
                  fullWidth
                  disabled={busyAction !== null}
                  onPress={() => void handleOpenInBrowser()}
                />
              </View>
            ) : null}
            <Button
              label={gt`Cancel`}
              icon="xmark"
              tone="text"
              size="compact"
              disabled={!canRespond || busyAction !== null}
              onPress={() => void handleCancel()}
            />
          </View>
          {!compact && autoLoginBlockedReason ? (
            <Text className="text-xs text-foreground-muted">{autoLoginBlockedReason}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function VaultSsoNoticeCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly noticeChallenge: OrchestrationV2VaultSsoChallenge;
  readonly createdAt: string;
}) {
  const liveChallenges = useAtomValue(vaultEnvironment.ssoChallengesAtom(props.environmentId));
  const liveChallenge = liveChallenges.find(
    (candidate) => candidate.id === props.noticeChallenge.challengeId,
  );
  const challenge: VaultSsoChallenge = liveChallenge ?? {
    id: props.noticeChallenge.challengeId,
    profileId: props.noticeChallenge.profileId,
    profileName: props.noticeChallenge.profileName,
    provider: props.noticeChallenge.provider,
    scope: "global",
    projectId: null,
    threadId: props.threadId,
    verificationUrl: props.noticeChallenge.verificationUrl,
    userCode: props.noticeChallenge.userCode,
    createdAt: props.createdAt,
    expiresAt: props.noticeChallenge.expiresAt,
    status: props.noticeChallenge.status,
    hasAutoLoginCredentials: false,
    hasPasskey: false,
    originAllowed: false,
    captchaDetected: props.noticeChallenge.status === "captcha_fallback",
  };
  return <VaultSsoChallengeCard environmentId={props.environmentId} challenge={challenge} />;
}
