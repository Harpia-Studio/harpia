import { useEffect, useState } from "react";
import type {
  ApprovalRequestRecord,
  ApprovalResolveParams,
  ApprovalResolveResult,
} from "@harpia/protocol";
import { KeyRound, Lock, ShieldAlert, X } from "lucide-react";

export interface ApprovalModalProps {
  request: ApprovalRequestRecord | null;
  queueCount: number;
  onResolve: (params: ApprovalResolveParams) => Promise<ApprovalResolveResult>;
}

export function ApprovalModal({ request, queueCount, onResolve }: ApprovalModalProps) {
  const [confirmationCode, setConfirmationCode] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remainingSecs, setRemainingSecs] = useState(0);

  useEffect(() => {
    setConfirmationCode("");
    setSecretValue("");
    setError(null);
    setSubmitting(false);
  }, [request?.id]);

  useEffect(() => {
    if (!request) return;
    const update = () => {
      const diff = Math.max(0, Math.ceil((request.expiresAtMs - Date.now()) / 1000));
      setRemainingSecs(diff);
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [request]);

  if (!request) return null;

  const isSecretFill = Boolean(request.secretFillSpec);
  const needs2Fa = request.requiresStrong2fa;
  const codeMatches =
    !needs2Fa ||
    (Boolean(request.challengeCode) && confirmationCode.trim() === request.challengeCode);
  const canApprove =
    !submitting &&
    remainingSecs > 0 &&
    codeMatches &&
    (!isSecretFill || secretValue.length > 0);

  const handleDecision = async (approve: boolean) => {
    setError(null);
    setSubmitting(true);
    try {
      await onResolve({
        requestId: request.id,
        approve,
        confirmationCode: needs2Fa && approve ? confirmationCode.trim() : null,
        secretValue: isSecretFill && approve ? secretValue : null,
        reason: approve ? null : "Denied by user in Harpia Approval Modal",
      });
      setSecretValue("");
      setConfirmationCode("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="harpia-approval-modal-title"
    >
      <div className="w-full max-w-lg rounded-lg border border-[#D9531E]/60 bg-[#0F1115] text-white shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-md bg-[#D9531E]/15 text-[#D9531E]">
              {isSecretFill ? <KeyRound className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />}
            </span>
            <div>
              <h2 id="harpia-approval-modal-title" className="text-sm font-semibold text-white">
                {isSecretFill
                  ? "Human-Only Secret Entry"
                  : needs2Fa
                    ? "2FA Security Approval Required"
                    : "Agent Action Approval Required"}
              </h2>
              <p className="text-xs text-zinc-400">
                Requested by{" "}
                <span className="font-mono text-zinc-200">
                  {request.callerAgent ?? request.callerKind}
                </span>
                {queueCount > 1 ? ` · ${queueCount} pending` : ""}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="rounded bg-white/5 px-2 py-0.5 font-mono text-xs text-zinc-300">
              {remainingSecs}s
            </span>
            <button
              type="button"
              onClick={() => void handleDecision(false)}
              disabled={submitting}
              aria-label="Deny request"
              className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="space-y-4 px-5 py-4 text-sm">
          <div className="rounded-md border border-white/10 bg-white/[0.03] p-3">
            <div className="text-xs uppercase tracking-wide text-zinc-400">Action</div>
            <div className="mt-1 font-medium text-white">{request.summary}</div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-zinc-400">
              <span>method: {request.method}</span>
              <span>sha256: {request.payloadSha256.slice(0, 12)}</span>
            </div>
          </div>

          {isSecretFill && request.secretFillSpec ? (
            <div className="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-950/20 p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-300">
                <Lock className="h-3.5 w-3.5" />
                Zero-Plaintext Guarantee
              </div>
              <p className="text-xs text-zinc-300">
                This value is sealed directly into your local encrypted Vault (
                <span className="font-mono text-white">{request.secretFillSpec.name}</span> ·{" "}
                {request.secretFillSpec.scope} scope). The AI agent will{" "}
                <strong className="text-white">never</strong> be able to read its value.
              </p>
              <label className="block pt-1">
                <span className="text-xs text-zinc-300">Secret value</span>
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={secretValue}
                  onChange={(e) => setSecretValue(e.target.value)}
                  placeholder={`Enter value for ${request.secretFillSpec.name}`}
                  className="mt-1 w-full rounded-md border border-white/15 bg-black/50 px-3 py-2 font-mono text-sm text-white placeholder:text-zinc-500 focus:border-[#D9531E] focus:outline-none"
                />
              </label>
            </div>
          ) : null}

          {needs2Fa && request.challengeCode ? (
            <div className="space-y-2 rounded-md border border-[#D9531E]/40 bg-[#D9531E]/5 p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-zinc-200">
                  Type this 2FA verification code to approve:
                </span>
                <span
                  data-testid="harpia-2fa-challenge-code"
                  className="select-all rounded bg-black/60 px-2.5 py-1 font-mono text-base font-bold tracking-widest text-[#D9531E]"
                >
                  {request.challengeCode}
                </span>
              </div>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                maxLength={6}
                value={confirmationCode}
                onChange={(e) => setConfirmationCode(e.target.value)}
                placeholder="Enter 6-digit code"
                className="w-full rounded-md border border-white/15 bg-black/50 px-3 py-2 font-mono text-sm tracking-widest text-white placeholder:text-zinc-500 focus:border-[#D9531E] focus:outline-none"
              />
            </div>
          ) : null}

          {error ? (
            <div className="rounded-md border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2.5 border-t border-white/10 px-5 py-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision(false)}
            className="rounded-md border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-50"
          >
            Deny
          </button>
          <button
            type="button"
            disabled={!canApprove}
            onClick={() => void handleDecision(true)}
            className="rounded-md bg-[#D9531E] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#e55e28] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {submitting
              ? "Processing..."
              : isSecretFill
                ? "Seal Secret in Vault"
                : "Approve Action"}
          </button>
        </div>
      </div>
    </div>
  );
}
