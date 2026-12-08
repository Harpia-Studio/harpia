import React, { useState } from "react";

export interface WebConnectProps {
  defaultWsUrl: string;
  onConnect: (wsUrl: string) => void;
}

export function WebConnect({ defaultWsUrl, onConnect }: WebConnectProps) {
  const [wsUrl, setWsUrl] = useState(defaultWsUrl);
  const [pairingCode, setPairingCode] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = wsUrl.trim();
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
        setError("Endpoint must start with ws:// or wss://");
        return;
      }
      setError(null);
      onConnect(trimmed);
    } catch {
      setError("Enter a valid WebSocket URL (e.g. ws://127.0.0.1:4173/ws)");
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0f1115] p-6 text-slate-100">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md space-y-4 rounded-xl border border-[#262b36] bg-[#161920] p-6 shadow-2xl"
      >
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#d9531e] text-sm font-bold text-white">
            H
          </div>
          <div>
            <h1 className="text-sm font-semibold">Harpia Studio Web Client</h1>
            <p className="text-xs text-slate-400">Connect to a local or E2EE-paired Harpia server</p>
          </div>
        </div>

        <div className="space-y-1">
          <label className="block text-xs font-medium text-slate-300">Server WebSocket URL</label>
          <div className="flex items-center gap-2 rounded-md border border-[#262b36] bg-[#0f1115] px-2.5 py-2">
            <span className="font-mono text-[10px] font-bold text-[#d9531e]">WS</span>
            <input
              type="text"
              value={wsUrl}
              onChange={(e) => setWsUrl(e.target.value)}
              className="w-full bg-transparent font-mono text-xs focus:outline-none"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="block text-xs font-medium text-slate-300">
            Pairing Code (optional for remote hosts)
          </label>
          <input
            type="text"
            value={pairingCode}
            onChange={(e) => setPairingCode(e.target.value)}
            placeholder="HARPIA-XXXX-XXXX"
            className="w-full rounded-md border border-[#262b36] bg-[#0f1115] px-3 py-2 font-mono text-xs focus:outline-none"
          />
        </div>

        <div className="flex items-start gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-2.5 text-[11px] text-emerald-200">
          <span className="font-mono text-[10px] font-bold text-emerald-400">E2EE</span>
          <span>
            Loopback connections stay strictly on this machine. Remote sessions require E2EE device pairing.
          </span>
        </div>

        {error && (
          <div className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error}
          </div>
        )}

        <button
          type="submit"
          className="w-full rounded-md bg-[#d9531e] py-2 text-xs font-semibold text-white hover:bg-[#ea622c]"
        >
          Connect to Harpia Host
        </button>
      </form>
    </div>
  );
}
