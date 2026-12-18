import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ThreadId,
  type VaultSsoChallenge,
  type VaultSsoChallengeStatus,
} from "@harpia/contracts";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  KeyRoundIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { usePreviewAvailable } from "~/browser/previewRuntime";
import { isElectron } from "~/env";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { ensureLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { vaultAtoms } from "~/state/vault";
import { openPreviewSession } from "../preview/openPreviewSession";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

const ACTIVE_STATUSES = new Set<VaultSsoChallengeStatus>([
  "pending",
  "authenticating",
  "captcha_fallback",
]);

function isActiveStatus(status: VaultSsoChallengeStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

function isLocalWebHost(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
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

function statusBadgeVariant(status: VaultSsoChallengeStatus) {
  switch (status) {
    case "pending":
    case "captcha_fallback":
      return "warning" as const;
    case "authenticating":
      return "info" as const;
    case "approved":
      return "success" as const;
    case "failed":
      return "error" as const;
    case "cancelled":
    case "expired":
      return "secondary" as const;
  }
}

export function VaultSsoChallengeCard({
  environmentId,
  challenge,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly challenge: VaultSsoChallenge;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const canRespond = useAtomValue(vaultAtoms.respondSsoChallenge.permissionAtom(environmentId));
  const respondSsoChallenge = useAtomCommand(vaultAtoms.respondSsoChallenge);
  const openPreview = useAtomCommand(previewEnvironment.open);
  const previewAvailable = usePreviewAvailable(environmentId);

  const active = isActiveStatus(challenge.status);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyAction, setBusyAction] = useState<
    "approve_auto_login" | "open_browser" | "open_embedded" | "cancel" | null
  >(null);

  const expiresAtMs = Date.parse(challenge.expiresAt);
  const remaining = active ? formatRemainingCountdown(challenge.expiresAt, nowMs) : null;
  const shouldTick = active && Number.isFinite(expiresAtMs) && remaining !== null;

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- 1s text countdown tick while SSO challenge is active and unexpired
  useEffect(() => {
    if (!shouldTick) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresAtMs) {
        window.clearInterval(timer);
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [shouldTick, expiresAtMs]);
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

  const canOpenEmbeddedBrowser = Boolean(
    challenge.verificationUrl &&
    challenge.threadId &&
    previewAvailable &&
    (isElectron || isLocalWebHost()),
  );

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
    void ensureLocalApi().shell.openExternal(url);
    if (canRespond) {
      await respondSsoChallenge({
        environmentId,
        input: { challengeId: challenge.id, action: "mark_manual_opened" },
      });
    }
    setBusyAction(null);
  };

  const handleOpenInEmbeddedBrowser = async () => {
    const url = challenge.verificationUrl;
    const threadId = challenge.threadId;
    if (!url || !threadId || busyAction !== null) return;
    setBusyAction("open_embedded");
    const threadRef = { environmentId, threadId: threadId as ThreadId };
    const result = await openPreviewSession({
      openPreview,
      threadRef,
      url,
    });
    if (result._tag === "Success") {
      useRightPanelStore.getState().openBrowser(threadRef, result.value.tabId);
      if (canRespond) {
        await respondSsoChallenge({
          environmentId,
          input: { challengeId: challenge.id, action: "mark_manual_opened" },
        });
      }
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

  const approveButton = (
    <Button
      type="button"
      size="xs"
      disabled={autoLoginDisabled}
      onClick={() => void handleApproveAutoLogin()}
    >
      {busyAction === "approve_auto_login" || challenge.status === "authenticating" ? (
        <Spinner size="xs" aria-hidden />
      ) : (
        <ShieldCheckIcon aria-hidden />
      )}
      <T>Approve Auto-Login</T>
    </Button>
  );

  return (
    <div
      data-slot="vault-sso-challenge-card"
      data-vault-sso-challenge={active ? "" : undefined}
      data-challenge-id={challenge.id}
      data-challenge-status={challenge.status}
      className={
        compact
          ? "flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/70 bg-card p-3 shadow-sm"
          : "flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
      }
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background text-foreground">
            <KeyRoundIcon aria-hidden className="size-3.5" />
          </span>
          <span className="truncate text-sm font-medium text-foreground">
            {challenge.profileName}
          </span>
          <Badge variant="outline" size="sm">
            {challenge.provider}
          </Badge>
          <Badge variant={statusBadgeVariant(challenge.status)} size="sm">
            {statusLabel}
          </Badge>
        </div>
        {active ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
            <ClockIcon aria-hidden className="size-3.5" />
            {remaining ? gt`Expires in ${{ remaining }}` : gt`Expired`}
          </span>
        ) : null}
      </div>

      {challenge.verificationUrl || challenge.userCode ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border/50 bg-background/60 px-3 py-2 text-xs">
          {challenge.verificationUrl ? (
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-muted-foreground">
                <T>URL</T>
              </span>
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    className="min-w-0 truncate text-left font-mono text-foreground underline-offset-2 hover:underline"
                    onClick={() => void handleOpenInBrowser()}
                  />
                }
                label={challenge.verificationUrl}
              >
                {challenge.verificationUrl}
              </SharedTooltipTrigger>
            </div>
          ) : null}
          {challenge.userCode ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-muted-foreground">
                  <T>Code</T>
                </span>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-semibold tracking-wider text-foreground select-all">
                  {challenge.userCode}
                </code>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => copyToClipboard(challenge.userCode ?? "")}
              >
                {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                {isCopied ? (
                  <T>Copied</T>
                ) : (
                  gt({ context: "verb, copies device code to clipboard" })`Copy`
                )}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {challenge.status === "authenticating" || busyAction === "approve_auto_login" ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-start gap-2.5 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-xs transition-opacity duration-200 ease-out motion-reduce:transition-none"
        >
          <Spinner size="xs" className="mt-0.5 shrink-0" aria-hidden />
          <div className="grid gap-0.5">
            <span className="font-medium text-foreground">
              <T>Signing in automatically in the background...</T>
            </span>
            <span className="text-muted-foreground">
              <T>
                Using your sealed credentials and 2FA key. No browser window needed. Usually
                finishes in 5-15 seconds.
              </T>
            </span>
          </div>
        </div>
      ) : null}

      {showCaptchaBanner ? (
        <Alert variant="warning" size="compact">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>
            <T>CAPTCHA detected</T>
          </AlertTitle>
          <AlertDescription>
            <T>Automation aborted safely. Click Open in Browser to finish signing in manually.</T>
          </AlertDescription>
        </Alert>
      ) : null}

      {challenge.errorMessage ? (
        <Alert variant="error" size="compact">
          <CircleAlertIcon aria-hidden />
          <AlertDescription>{challenge.errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {active ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {autoLoginBlockedReason ? (
              <SharedTooltipTrigger
                render={<span className="inline-flex" />}
                label={autoLoginBlockedReason}
              >
                {approveButton}
              </SharedTooltipTrigger>
            ) : (
              approveButton
            )}
            {challenge.verificationUrl ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busyAction !== null}
                onClick={() => void handleOpenInBrowser()}
              >
                <ExternalLinkIcon aria-hidden />
                <T>Open in Browser</T>
              </Button>
            ) : null}
            {canOpenEmbeddedBrowser ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busyAction !== null}
                onClick={() => void handleOpenInEmbeddedBrowser()}
              >
                <GlobeIcon aria-hidden />
                <T>Open in Embedded Browser</T>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!canRespond || busyAction !== null}
              onClick={() => void handleCancel()}
            >
              <XIcon aria-hidden />
              <T>Cancel</T>
            </Button>
          </div>
          {!compact && autoLoginBlockedReason ? (
            <p className="text-xs text-muted-foreground">{autoLoginBlockedReason}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
