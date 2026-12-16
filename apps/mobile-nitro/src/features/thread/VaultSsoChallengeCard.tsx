import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@harpia/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type OrchestrationV2VaultSsoChallenge,
  type ThreadId,
  type VaultSsoChallenge,
  type VaultSsoChallengeStatus,
} from "@harpia/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { vaultEnvironment } from "../../state/vault.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Card, RequestError, RequestNote } from "./RequestCards.tsx";

const ACTIVE_STATUSES = new Set<VaultSsoChallengeStatus>([
  "pending",
  "authenticating",
  "captcha_fallback",
]);

export function isActiveVaultSsoStatus(status: VaultSsoChallengeStatus): boolean {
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

export function VaultSsoNoticeCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly noticeChallenge: OrchestrationV2VaultSsoChallenge;
  readonly startedAt: DateTime.Utc | null;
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
    createdAt:
      props.startedAt !== null
        ? DateTime.formatIso(props.startedAt)
        : props.noticeChallenge.expiresAt,
    expiresAt: props.noticeChallenge.expiresAt,
    status: props.noticeChallenge.status,
    hasAutoLoginCredentials: false,
    hasPasskey: false,
    originAllowed: false,
    captchaDetected: props.noticeChallenge.status === "captcha_fallback",
  };
  return <VaultSsoChallengeCard environmentId={props.environmentId} challenge={challenge} />;
}

export function VaultSsoChallengeCard(props: {
  readonly environmentId: EnvironmentId;
  readonly challenge: VaultSsoChallenge;
  readonly compact?: boolean;
}) {
  const { environmentId, challenge, compact = false } = props;
  const theme = useTheme();
  const m = useMessages();
  const canRespond = useAtomValue(
    vaultEnvironment.respondSsoChallenge.permissionAtom(environmentId),
  );
  const active = isActiveVaultSsoStatus(challenge.status);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyAction, setBusyAction] = useState<
    "approve_auto_login" | "open_browser" | "cancel" | null
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);

  const expiresAtMs = Date.parse(challenge.expiresAt);
  const remaining = active ? formatRemainingCountdown(challenge.expiresAt, nowMs) : null;
  const shouldTick = active && Number.isFinite(expiresAtMs) && remaining !== null;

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

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );
  const hasAutoLoginMaterial = challenge.hasAutoLoginCredentials || challenge.hasPasskey;
  const autoLoginBlockedReason = !canRespond
    ? m(msg("You do not have permission to approve SSO challenges in this environment."))
    : !challenge.originAllowed
      ? m(msg("The verification URL origin is not allowed by this profile's SSO allowlist."))
      : !hasAutoLoginMaterial
        ? m(
            msg(
              "Add a web credential or passkey for this profile in Vault Settings to enable auto-login.",
            ),
          )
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
        return m(msg("Pending"));
      case "authenticating":
        return m(msg("Authenticating"));
      case "captcha_fallback":
        return m(msg("Manual required"));
      case "approved":
        return m(msg("Approved"));
      case "cancelled":
        return m(msg("Cancelled"));
      case "expired":
        return m(msg("Expired"));
      case "failed":
        return m(msg("Failed"));
    }
  })();

  const statusColor = (() => {
    switch (challenge.status) {
      case "pending":
      case "captcha_fallback":
        return theme.warningForeground;
      case "authenticating":
        return theme.working;
      case "approved":
        return theme.done;
      case "failed":
        return theme.danger;
      case "cancelled":
      case "expired":
        return theme.muted;
    }
  })();

  const runRespond = async (
    kind: "approve_auto_login" | "open_browser" | "cancel",
    action: "approve_auto_login" | "mark_manual_opened" | "cancel",
  ) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusyAction(kind);
    setActionError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.respondSsoChallenge,
      {
        environmentId,
        input: { challengeId: challenge.id, action },
      },
      { reportFailure: false },
    ).finally(() => {
      inFlightRef.current = false;
      setBusyAction(null);
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setActionError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not update SSO challenge.")),
      );
    }
  };

  const handleCopyCode = () => {
    if (!challenge.userCode) return;
    copyText(challenge.userCode);
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1_500);
  };

  const handleOpenInBrowser = async () => {
    const url = challenge.verificationUrl;
    if (!url || busyAction !== null) return;
    openUrl(url);
    if (canRespond) {
      await runRespond("open_browser", "mark_manual_opened");
    }
  };

  return (
    <Card>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          <Icon name="key.fill" size={14} color={theme.icon} />
          <Text
            fontSize={compact ? 15 : 16}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
          >
            {challenge.profileName}
          </Text>
          <View
            layout={{
              paddingLeft: 8,
              paddingRight: 8,
              paddingTop: 2,
              paddingBottom: 2,
              borderWidth: 1,
            }}
            style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 10 }}
          >
            <Text fontSize={11} fontWeight="medium" color={theme.secondary}>
              {challenge.provider}
            </Text>
          </View>
          <View
            layout={{
              paddingLeft: 8,
              paddingRight: 8,
              paddingTop: 2,
              paddingBottom: 2,
            }}
            style={{ background: theme.subtle, cornerRadius: 10 }}
          >
            <Text fontSize={11} fontWeight="medium" color={statusColor}>
              {statusLabel}
            </Text>
          </View>
        </View>
        {active ? (
          <Text fontSize={12} color={theme.muted}>
            {remaining ? m(msg`Expires in ${{ remaining }}`) : m(msg("Expired"))}
          </Text>
        ) : null}
      </View>

      {challenge.verificationUrl || challenge.userCode ? (
        <View
          layout={{ gap: 8, padding: 12, borderWidth: 1 }}
          style={{ background: theme.groupedCard, borderColor: theme.border, cornerRadius: 14 }}
        >
          {challenge.verificationUrl ? (
            <Pressable onPress={() => void handleOpenInBrowser()} layout={{ gap: 2 }}>
              <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                {m(msg("URL"))}
              </Text>
              <Text fontSize={13} color={theme.primaryText} numberOfLines={2}>
                {challenge.verificationUrl}
              </Text>
            </Pressable>
          ) : null}
          {challenge.userCode ? (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                  {m(msg("Code"))}
                </Text>
                <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
                  {challenge.userCode}
                </Text>
              </View>
              <Button
                label={
                  copied
                    ? m(msg("Copied"))
                    : m(msg({ context: "verb, copies device code to clipboard" })`Copy`)
                }
                icon={copied ? "checkmark" : "doc.on.doc"}
                tone="secondary"
                compact
                onPress={handleCopyCode}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {showCaptchaBanner ? (
        <View
          layout={{ gap: 4, padding: 12, borderWidth: 1 }}
          style={{
            background: theme.subtle,
            borderColor: theme.warningForeground,
            cornerRadius: 12,
          }}
        >
          <Text fontSize={13} fontWeight="bold" color={theme.warningForeground}>
            {m(msg("CAPTCHA detected"))}
          </Text>
          <Text fontSize={13} lineHeight={18} color={theme.secondary}>
            {m(
              msg("Automation aborted safely. Tap Open in Browser to finish signing in manually."),
            )}
          </Text>
        </View>
      ) : null}

      <RequestError message={challenge.errorMessage ?? actionError} />

      {active ? (
        <View layout={{ gap: 8 }}>
          <Button
            label={
              busyAction === "approve_auto_login" || challenge.status === "authenticating"
                ? m(msg("Authenticating"))
                : m(msg("Approve Auto-Login"))
            }
            icon="checkmark.shield"
            tone="primary"
            fullWidth
            disabled={autoLoginDisabled}
            onPress={() => void runRespond("approve_auto_login", "approve_auto_login")}
          />
          {challenge.verificationUrl ? (
            <Button
              label={m(msg("Open in Browser"))}
              icon="safari"
              tone="secondary"
              fullWidth
              disabled={busyAction !== null}
              onPress={() => void handleOpenInBrowser()}
            />
          ) : null}
          <Button
            label={m(msg("Cancel"))}
            tone="text"
            fullWidth
            disabled={!canRespond || busyAction !== null}
            onPress={() => void runRespond("cancel", "cancel")}
          />
          {!compact && autoLoginBlockedReason ? (
            <RequestNote>{autoLoginBlockedReason}</RequestNote>
          ) : null}
        </View>
      ) : null}
    </Card>
  );
}
