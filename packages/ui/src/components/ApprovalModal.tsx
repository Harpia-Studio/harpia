import { useCallback, useEffect, useState, type MouseEvent } from "react";
import type {
  ApprovalRequestRecord,
  ApprovalResolveParams,
  ApprovalResolveResult,
} from "@harpia/protocol";
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, Terminal, UserCheck } from "lucide-react";

export interface ApprovalModalProps {
  request: ApprovalRequestRecord | null;
  queueCount: number;
  onResolve: (params: ApprovalResolveParams) => Promise<ApprovalResolveResult>;
}

type ModalKind = "secret-entry" | "cli-execution" | "protected-action";

function inferKind(request: ApprovalRequestRecord): ModalKind {
  if (request.secretFillSpec) return "secret-entry";
  const m = request.method.toLowerCase();
  if (m.startsWith("vault.cli.") || m.startsWith("cli.") || m.startsWith("terminal.")) {
    return "cli-execution";
  }
  return "protected-action";
}

export function ApprovalModal({ request, queueCount, onResolve }: ApprovalModalProps) {
  const [secretValue, setSecretValue] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remainingSecs, setRemainingSecs] = useState(0);

  useEffect(() => {
    setSecretValue("");
    setShowSecret(false);
    setError(null);
    setSubmitting(false);
  }, [request?.id]);

  const handleDecision = useCallback(
    async (approve: boolean, event?: MouseEvent<HTMLButtonElement>, timedOut = false) => {
      if (!request) return;
      if (approve && event && !event.isTrusted) {
        setError("Authorization requires a direct human click.");
        return;
      }
      setError(null);
      setSubmitting(true);
      try {
        await onResolve({
          requestId: request.id,
          approve,
          confirmationCode:
            request.requiresStrong2fa && approve ? (request.challengeCode ?? null) : null,
          secretValue: request.secretFillSpec && approve ? secretValue : null,
          reason: approve
            ? null
            : timedOut
              ? "Timed out after 90 seconds in Harpia Authorization Modal"
              : "Denied by user in Harpia Authorization Modal",
        });
        setSecretValue("");
        setShowSecret(false);
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
        const isTerminal =
          !approve ||
          message.includes("already expired") ||
          message.includes("already denied") ||
          message.includes("already approved") ||
          message.includes("not found");
        if (!isTerminal) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setSubmitting(false);
      }
    },
    [onResolve, request, secretValue]
  );

  useEffect(() => {
    if (!request) return;
    let autoDenied = false;
    const update = () => {
      const diff = Math.max(0, Math.ceil((request.expiresAtMs - Date.now()) / 1000));
      setRemainingSecs(diff);
      if (diff === 0 && !autoDenied) {
        autoDenied = true;
        void handleDecision(false, undefined, true);
      }
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [handleDecision, request]);

  if (!request) return null;

  const kind = inferKind(request);
  const isSecretFill = kind === "secret-entry" && Boolean(request.secretFillSpec);
  const isExpired = remainingSecs <= 0;
  const canApprove = !submitting && !isExpired && (!isSecretFill || secretValue.length > 0);
  const HeaderIcon =
    kind === "secret-entry" ? KeyRound : kind === "cli-execution" ? Terminal : ShieldCheck;
  const title =
    kind === "secret-entry"
      ? "Human-Only Secret Entry"
      : kind === "cli-execution"
        ? "CLI Execution Authorization"
        : "Protected Permission Authorization";

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4 backdrop-blur-[2px]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="harpia-approval-modal-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--harpia-rust-ring)] bg-[var(--harpia-rust-soft)] text-[var(--harpia-rust-ink)]">
              <HeaderIcon className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2
                id="harpia-approval-modal-title"
                className="truncate text-sm font-semibold text-foreground"
              >
                {title}
              </h2>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                Requested by{" "}
                <span className="font-mono text-foreground/90">
                  {request.callerAgent ?? request.callerKind}
                </span>
                {queueCount > 1 ? ` · 1 of ${queueCount} pending` : ""}
              </p>
            </div>
          </div>
          <span className="shrink-0 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
            {remainingSecs}s
          </span>
        </div>

        <div className="space-y-4 px-5 py-4 text-sm">
          <div className="rounded-lg border border-border bg-background/85 p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {kind === "cli-execution"
                ? "CLI Request"
                : kind === "secret-entry"
                  ? "Secret Request"
                  : "Protected Action"}
            </div>
            <div className="mt-1.5 text-sm font-medium leading-snug text-foreground">
              {request.summary}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-muted-foreground">
              <span>method: {request.method}</span>
              <span>sha256: {request.payloadSha256.slice(0, 12)}</span>
            </div>
          </div>

          {isSecretFill && request.secretFillSpec ? (
            <div className="space-y-2.5 rounded-lg border border-border bg-background/85 p-3.5">
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <Lock
                  className="h-3.5 w-3.5 shrink-0 text-[var(--harpia-rust-ink)]"
                  aria-hidden="true"
                />
                <span>Zero-Plaintext Vault Seal</span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Sealed directly into your local encrypted Vault (
                <span className="font-mono text-foreground">{request.secretFillSpec.name}</span> ·{" "}
                {request.secretFillSpec.scope} scope). AI agents can{" "}
                <strong className="font-medium text-foreground">never</strong> read its value.
              </p>
              <label className="block pt-1">
                <span className="text-xs font-medium text-foreground/90">Secret value</span>
                <div className="relative mt-1.5">
                  <input
                    type={showSecret ? "text" : "password"}
                    autoComplete="off"
                    autoFocus
                    spellCheck={false}
                    value={secretValue}
                    onChange={(e) => setSecretValue(e.target.value)}
                    placeholder={`Enter value for ${request.secretFillSpec.name}`}
                    className="w-full rounded-md border border-border bg-card py-2 pl-3 pr-9 font-mono text-sm text-foreground placeholder:text-muted-foreground/70 outline-none focus:border-[var(--harpia-rust-ring)] focus:ring-2 focus:ring-[var(--harpia-rust-ring)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret((prev) => !prev)}
                    aria-label={showSecret ? "Hide secret value" : "Show secret value"}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground hover:text-foreground"
                  >
                    {showSecret ? (
                      <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </label>
            </div>
          ) : null}

          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <UserCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>
              Only a direct human click here can authorize. Click Deny or wait for the 90s timeout
              to reject.
            </span>
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-border bg-background/40 px-5 py-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision(false)}
            className="rounded-md border border-border bg-background px-3.5 py-2 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={!canApprove}
            onClick={(e) => void handleDecision(true, e)}
            className="rounded-md bg-[var(--harpia-rust-fill)] px-4 py-2 text-xs font-semibold text-white hover:bg-[var(--harpia-rust)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            {submitting
              ? "Authorizing..."
              : isExpired
                ? "Request expired"
                : isSecretFill
                  ? "Seal Secret & Authorize"
                  : kind === "cli-execution"
                    ? "Yes, I authorize CLI"
                    : "Yes, I authorize"}
          </button>
        </div>
      </div>
    </div>
  );
}
