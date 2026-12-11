import React, { useState } from "react";
import { HarpiaMark } from "@harpia/brand/react";
import { resolveConnectWsUrl } from "./web-auth";

export interface WebConnectSubmitPayload {
  wsUrl: string;
  token: string;
}

export interface WebConnectProps {
  defaultWsUrl: string;
  initialError?: string | null;
  onConnect: (payload: WebConnectSubmitPayload) => Promise<string | null> | string | null | void;
}

export function WebConnect({ defaultWsUrl, initialError = null, onConnect }: WebConnectProps) {
  const [wsUrl, setWsUrl] = useState(defaultWsUrl);
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const validated = resolveConnectWsUrl(wsUrl);
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    const trimmedToken = token.trim();
    if (!trimmedToken) {
      setError("Enter the HARPIA_AUTH_TOKEN configured on the server.");
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const nextError = await onConnect({ wsUrl: validated.wsUrl, token: trimmedToken });
      if (typeof nextError === "string" && nextError.trim()) {
        setError(nextError);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to connect to Harpia server.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0f1115] p-6 text-slate-100">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md space-y-4 rounded-xl border border-[#262b36] bg-[#161920] p-6 shadow-2xl"
      >
        <div className="flex items-center gap-2.5">
          <HarpiaMark theme="transparent" size={40} className="shrink-0" />
          <div>
            <h1 className="text-sm font-semibold">Harpia Studio Web Client</h1>
            <p className="text-xs text-slate-400">
              Authenticate with your server access token to open the workspace
            </p>
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="harpia-ws-url" className="block text-xs font-medium text-slate-300">
            Server WebSocket URL
          </label>
          <div className="flex items-center gap-2 rounded-md border border-[#262b36] bg-[#0f1115] px-2.5 py-2">
            <span className="font-mono text-[10px] font-bold text-[#d9531e]">WS</span>
            <input
              id="harpia-ws-url"
              type="text"
              value={wsUrl}
              onChange={(e) => setWsUrl(e.target.value)}
              disabled={submitting}
              autoComplete="off"
              spellCheck={false}
              className="w-full bg-transparent font-mono text-xs focus:outline-none disabled:opacity-60"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="harpia-auth-token" className="block text-xs font-medium text-slate-300">
            Access Token (HARPIA_AUTH_TOKEN)
          </label>
          <div className="flex items-center gap-2 rounded-md border border-[#262b36] bg-[#0f1115] px-2.5 py-2">
            <input
              id="harpia-auth-token"
              type={showToken ? "text" : "password"}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Paste server bearer token"
              disabled={submitting}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className="w-full bg-transparent font-mono text-xs focus:outline-none disabled:opacity-60"
            />
            <button
              type="button"
              onClick={() => setShowToken((prev) => !prev)}
              disabled={submitting}
              className="shrink-0 text-[11px] font-medium text-slate-400 hover:text-slate-200 disabled:opacity-60"
            >
              {showToken ? "Hide" : "Show"}
            </button>
          </div>
        </div>

        <div className="flex items-start gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-2.5 text-[11px] text-emerald-200">
          <span className="font-mono text-[10px] font-bold text-emerald-400">AUTH</span>
          <span>
            Your token is exchanged over HTTP for a single-use WebSocket ticket and stored only for
            this browser tab session.
          </span>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300"
          >
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-md bg-[#d9531e] py-2 text-xs font-semibold text-white hover:bg-[#ea622c] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {submitting ? "Connecting..." : "Connect to Harpia Host"}
        </button>
      </form>
    </div>
  );
}
